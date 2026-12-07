package app.harvestrun.gemma

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Content
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.OpenApiTool
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.tool
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * On-device Gemma for HarvestRun (Google AI Edge LiteRT-LM).
 *  - gemma-4-e2b: multimodal pickup / cooler photo checks.
 *  - functiongemma-270m: offline voice-to-tool calls.
 * Model files (.litertlm) are downloaded after install into filesDir/models, never bundled.
 * Only one engine is kept in memory at a time. All answers are advisory: the JS side validates
 * every reply with zod and the server re-checks every rule.
 */
class HarvestRunGemmaModule : Module() {
  private val lock = Any()
  private var loadedName: String? = null
  private var engine: Engine? = null
  private val downloading = mutableSetOf<String>()

  private val context get() = appContext.reactContext ?: throw CodedException("NO_CONTEXT", "React context is not ready", null)
  private fun modelsDir() = File(context.filesDir, "models").apply { mkdirs() }
  private fun modelFile(name: String): File {
    require(Regex("^[a-z0-9][a-z0-9.-]{0,63}$").matches(name)) { "Bad model name" }
    return File(modelsDir(), "$name.litertlm")
  }

  /** Load (or reuse) the engine for this model. GPU first, CPU if the phone has no usable GPU. */
  private fun engineFor(name: String, vision: Boolean): Engine = synchronized(lock) {
    if (loadedName == name) engine?.let { return it }
    engine?.close(); engine = null; loadedName = null
    val file = modelFile(name)
    if (!file.exists()) throw CodedException("MODEL_MISSING", "Model $name is not downloaded", null)
    fun build(backend: Backend) = Engine(EngineConfig(
      modelPath = file.absolutePath,
      backend = backend,
      visionBackend = if (vision) backend else null,
      cacheDir = context.cacheDir.path,
    )).also { it.initialize() }
    val e = try { build(Backend.GPU()) } catch (t: Throwable) { build(Backend.CPU()) }
    engine = e; loadedName = name
    e
  }

  /** content:// and file:// URIs → a readable file path for LiteRT-LM. */
  private fun localPath(uri: String): String {
    val u = Uri.parse(uri)
    return when (u.scheme) {
      null, "file" -> u.path ?: uri
      else -> {
        val out = File(context.cacheDir, "gemma-input-${System.nanoTime()}.jpg")
        context.contentResolver.openInputStream(u)?.use { input -> out.outputStream().use { input.copyTo(it) } }
          ?: throw CodedException("BAD_IMAGE", "Cannot read the photo", null)
        out.absolutePath
      }
    }
  }

  /** A tool definition from the app ({type:'function', function:{name, description, parameters}}) as an OpenAPI tool. */
  private class JsonTool(private val spec: JSONObject) : OpenApiTool {
    override fun getToolDescriptionJsonString(): String = spec.toString()
    override fun execute(paramsJsonString: String): String = "{}" // never run on the phone: the app executes after validation
  }

  private fun argsToJson(args: Any?): Any = when (args) {
    null -> JSONObject()
    is String -> try { JSONObject(args) } catch (_: Throwable) { JSONObject() }
    is Map<*, *> -> JSONObject(args as Map<*, *>)
    else -> try { JSONObject(args.toString()) } catch (_: Throwable) { JSONObject() }
  }

  override fun definition() = ModuleDefinition {
    Name("HarvestRunGemma")
    Events("onDownloadProgress")

    AsyncFunction("availableModels") {
      modelsDir().listFiles { f -> f.name.endsWith(".litertlm") && f.length() > 0 }?.map { it.name.removeSuffix(".litertlm") } ?: emptyList<String>()
    }

    /** Download a model over HTTPS to a temp file, then move it into place. Emits progress about once per MB. */
    // wifiOnly: the connection is bound to the current unmetered network, so if Wi-Fi drops the
    // download fails instead of continuing over mobile data.
    AsyncFunction("downloadModel") { name: String, url: String, wifiOnly: Boolean?, promise: Promise ->
      val target = modelFile(name)
      if (!url.startsWith("https://")) { promise.reject(CodedException("BAD_URL", "Model URL must be https", null)); return@AsyncFunction }
      val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
      val network = cm.activeNetwork
      val unmetered = network != null && cm.getNetworkCapabilities(network)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) == true
      if (wifiOnly == true && !unmetered) { promise.reject(CodedException("NOT_ON_WIFI", "Waiting for Wi-Fi to download $name", null)); return@AsyncFunction }
      val boundNetwork = if (wifiOnly == true) network else null
      synchronized(downloading) {
        if (!downloading.add(name)) { promise.reject(CodedException("BUSY", "Already downloading $name", null)); return@AsyncFunction }
      }
      thread(name = "gemma-download-$name") {
        val part = File(target.parentFile, "${target.name}.part")
        try {
          var conn = (boundNetwork?.openConnection(URL(url)) ?: URL(url).openConnection()) as HttpURLConnection
          conn.instanceFollowRedirects = true
          conn.connectTimeout = 20_000; conn.readTimeout = 60_000
          if (conn.responseCode !in 200..299) throw CodedException("HTTP_${conn.responseCode}", "Download failed (${conn.responseCode})", null)
          val total = conn.contentLengthLong
          var done = 0L; var lastEmit = 0L
          conn.inputStream.use { input ->
            part.outputStream().use { out ->
              val buf = ByteArray(1 shl 16)
              while (true) {
                val n = input.read(buf); if (n < 0) break
                out.write(buf, 0, n); done += n
                if (done - lastEmit > 1_048_576) { lastEmit = done; sendEvent("onDownloadProgress", mapOf("name" to name, "bytes" to done.toDouble(), "total" to total.toDouble())) }
              }
            }
          }
          conn.disconnect()
          if (total > 0 && done != total) throw CodedException("INCOMPLETE", "Download was interrupted", null)
          synchronized(lock) { if (loadedName == name) { engine?.close(); engine = null; loadedName = null } }
          if (!part.renameTo(target)) throw CodedException("MOVE_FAILED", "Could not save the model", null)
          sendEvent("onDownloadProgress", mapOf("name" to name, "bytes" to done.toDouble(), "total" to done.toDouble()))
          promise.resolve(null)
        } catch (t: Throwable) {
          part.delete()
          promise.reject(CodedException("DOWNLOAD_FAILED", t.message ?: "Download failed", t))
        } finally {
          synchronized(downloading) { downloading.remove(name) }
        }
      }
    }

    AsyncFunction("deleteModel") { name: String ->
      synchronized(lock) { if (loadedName == name) { engine?.close(); engine = null; loadedName = null } }
      modelFile(name).delete()
    }

    /** Load a model ahead of time (first load takes several seconds), so later calls fit the app's time budget. */
    AsyncFunction("warmUp") { name: String ->
      engineFor(name, vision = name.startsWith("gemma"))
      true
    }

    AsyncFunction("generateWithImage") { model: String, prompt: String, imageUri: String ->
      val e = engineFor(model, vision = true)
      val path = localPath(imageUri)
      try {
        e.createConversation(ConversationConfig(samplerConfig = SamplerConfig(topK = 1, topP = 1.0, temperature = 0.0))).use { c ->
          c.sendMessage(Contents.of(Content.ImageFile(path), Content.Text(prompt))).toString()
        }
      } finally {
        if (path.contains("gemma-input-")) File(path).delete()
      }
    }

    /** Returns '{"name": ..., "arguments": {...}}' for the first tool call, or '' when the model calls none. */
    AsyncFunction("callTool") { model: String, prompt: String, toolsJson: String ->
      val e = engineFor(model, vision = false)
      val defs = JSONArray(toolsJson)
      val tools = (0 until defs.length()).map { i ->
        val d = defs.getJSONObject(i)
        tool(JsonTool(d.optJSONObject("function") ?: d))
      }
      e.createConversation(ConversationConfig(tools = tools, automaticToolCalling = false,
        samplerConfig = SamplerConfig(topK = 1, topP = 1.0, temperature = 0.0))).use { c ->
        val call = c.sendMessage(prompt).toolCalls.firstOrNull() ?: return@use ""
        JSONObject().put("name", call.name).put("arguments", argsToJson(call.arguments)).toString()
      }
    }

    OnDestroy {
      synchronized(lock) { engine?.close(); engine = null; loadedName = null }
    }
  }
}
