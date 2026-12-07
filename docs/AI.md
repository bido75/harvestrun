# HarvestRun AI layer (Google Gemma)

Gemma gives recommendations, photo checks and tool calls. Deterministic code still enforces the hard rules: payment splits, Stripe capture amounts, the 200 m geofence, the 40°F limit, WPS confirmations and vehicle capacity. Every model answer is validated with zod. If a call fails validation, times out or the model is off, the deterministic fallback runs and `ai_decision_logs` records why.

## What runs where

| Feature | Model (role) | Where it runs today | Fallback |
|---|---|---|---|
| Pickup cross-check: one photo vs. the farm's sealed manifest (label/ear tag OCR, package count, seals, cooler + ice) | Gemma 4 E2B (`vision`) | On-device in the dev/store build once the model has downloaded, else server via `/api/v1/ai/inspect-pickup` | Manual cross-check checklist. The farm's 40°F reading and the photo are still required |
| Onboarding cooler pre-screen (insulated cooler, ice packs, condition) | Gemma 4 E2B (`vision`) | On-device first, else server via `/api/v1/ai/inspect-equipment`. A confident "no cooler" asks for a retake | "Unavailable". An admin approves every cooler either way |
| Offline actions (clock-in/out, crates, weights, delivery photo) | FunctionGemma 270M for voice | Hash-chained queue replayed to `/api/v1/sync`; geofence and 40°F rules re-checked on replay | Same queue, typed instead of spoken |
| Voice copilot (`finalize_order_weight`, `log_harvest_crates`, `post_urgent_shift`, `verify_cold_chain_temp`) | FunctionGemma 270M (`tools`) | Server via `/api/v1/ai/voice-command`. On-device in the dev build | Built-in grammar parser that works offline |
| Batching and Pick & Deliver bundles | Gemma 4 26B MoE (`fast`) | Server: `POST /api/v1/ai/optimize-dispatch` (admin) | Greedy planner with the 90-minute cold-chain and capacity checks |
| Staffing and yield advice | Gemma 4 31B (`deep`) | Server: `GET /api/v1/ai/farm-insights` | Arithmetic baseline. Model changes are clamped (headcount ±2, pay ±15%, lead time ±50%) |
| Evidence review (compliance docs, disputes) | Gemma 4 31B (`deep`) | Server: `POST /api/v1/ai/review-evidence` (admin) | Verified facts only (temperature, transit time, number match) |
| Offline queue | none | Device (encrypted with SecureStore) → `POST /api/v1/sync` | n/a |

Voice commands never run until the user taps **Confirm**. Confirmed actions go through the offline queue, so a command works the same way with or without signal. Each queued event is hash-chained with SHA-256 and replayed once per `client_event_id`. A replay that no longer applies, such as an order that is already ready, comes back as a conflict.

## Turning on the server models

The server tries two providers in order. If one is missing, fails, times out or returns an answer that fails validation, the next one runs, then the deterministic fallback.

1. **Local server (optional):** any OpenAI-compatible endpoint at `AI_BASE_URL`, such as Ollama.
2. **Hosted Gemma on the Gemini API (recommended):** set `GEMINI_API_KEY`. No GPU or downloads needed.

### Hosted Gemma (Gemini API)

1. Create a key at https://aistudio.google.com/apikey.
2. Put it in `.env`: `GEMINI_API_KEY=...`
3. Restart `expo start`, because env vars load at startup.
4. Check Admin → AI. "Google Gemini API (hosted Gemma)" should show Reachable with ✓ next to each model.

Default model: `gemma-4-26b-a4b-it` for every role. `gemma-4-31b-it` was often too slow or busy on the free tier in live tests, so set `GEMINI_MODEL_DEEP=gemma-4-31b-it` only on a paid tier. Admin evidence review gets a 45 s budget. Override them with `GEMINI_MODEL_*`. Each hosted call has a 25 s budget (`GEMINI_TIMEOUT_MS`). When Google answers "high demand" (HTTP 429/503), the app retries once, then switches to the backup model (`GEMINI_MODEL_FALLBACK`, 26B by default) within the same budget. Hosted Gemma also reads PDF compliance documents, which the local path can't.

### Local server (Ollama)

1. Download the models. Expect several GB each:
   ```
   ollama pull gemma4:e2b
   ollama pull functiongemma
   ```
   On a machine with a 24 GB+ GPU (or a hosted vLLM/Vertex endpoint), also pull or serve `gemma4:26b` and `gemma4:31b` and set `AI_MODEL_FAST` and `AI_MODEL_DEEP` to those tags.
2. Set `AI_BASE_URL=http://localhost:11434/v1` in `.env`. The env keys are documented in `.env.example`.
3. Restart `expo start`.
4. Check the endpoint at Admin → AI, or with `GET /api/v1/ai/status`.

The 26B and 31B models need about 18 to 20 GB of GPU memory or RAM. A 16 GB machine with no GPU should map every role to `gemma4:e2b` and raise `AI_TIMEOUT_MS`.

## On-device inference (needs a development build)

The Android module lives in `modules/harvestrun-gemma` and is autolinked into dev and store builds. It wraps Google AI Edge LiteRT-LM (`litertlm-android` 0.18.1). Expo Go and web don't have it, so they use the server path.

- **Models download automatically after install.** When a farmer or worker is signed in and the phone is on Wi-Fi, the app fetches any missing model in the background (vision first), and again whenever the phone joins Wi-Fi. A failed download is retried on the next launch, or from the **On-device AI** card. The weights are too big to put inside the app package. The list comes from `GET /api/v1/ai/device-models`, and only https URLs are accepted.
  - `AI_DEVICE_MODEL_URL_VISION` defaults to `litert-community/gemma-4-E2B-it-litert-lm` on Hugging Face (about 2.6 GB, Apache-2.0).
  - `AI_DEVICE_MODEL_URL_TOOLS` is empty. Set it to a FunctionGemma 270M `.litertlm` file once you have one, for example a converted output of `ml/train_harvestrun_gemma.py`. Until then, voice commands use the server, then the offline parser.
- **Running the models:**
  - Only one model is loaded at a time.
  - GPU is tried first, with CPU as the fallback.
  - The vision model is preloaded at app start.
  - Each call has a time budget: 8 s for a photo and 3 s for a tool call. Past that, the app falls back to the server.
- **Model output is advisory.** The app validates every answer with zod, and the server re-checks every rule. Tool calls are returned, never run on the phone.
- **iOS:** not built yet. iOS uses the server path.
- **Build requirement:** the app compiles with Kotlin 2.3, set through `expo-build-properties`, because LiteRT-LM 0.18 needs it. If an EAS build fails in this module, check the LiteRT-LM release notes for API renames.

Bridge interface (`src/lib/ai/native-gemma.ts`): `availableModels`, `downloadModel`, `deleteModel`, `warmUp`, `generateWithImage`, `callTool`, and the `onDownloadProgress` event.

## Training (optional, GPU only)

No training is needed to use these features. `ml/train_harvestrun_gemma.py` is an Unsloth + QLoRA pipeline for FunctionGemma 270M and Gemma 4 E2B vision. Its tool schemas and output formats match the app's validators, so a fine-tuned model's calls are accepted by the app.

Before you rely on a fine-tuned model, replace the synthetic samples with real data:
- **Voice:** export accepted rows from `ai_decision_logs` where `feature = 'voice_command'`.
- **Vision:** use real labeled pickup photos.

The script needs a CUDA GPU, either Colab or a cloud GPU.

The GGUF output can be served through Ollama by setting `AI_MODEL_TOOLS`. Running it on a phone needs a separate `.litertlm` conversion.

## Phone limits

- Only E2B, E4B and FunctionGemma 270M run on phones. The 26B and 31B models stay on servers.
- Download model weights after install, over Wi-Fi. Don't bundle them in the app.
- The native module should keep only one model loaded at a time.
