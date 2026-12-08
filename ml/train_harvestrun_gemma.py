"""
HarvestRun Gemma fine-tuning (Unsloth + QLoRA). Needs a CUDA GPU (Colab T4/L4/A100 or a cloud GPU).

  pip install --upgrade "unsloth[colab-new] @ git+https://github.com/unslothai/unsloth.git"
  pip install --no-deps trl peft accelerate bitsandbytes pillow datasets
  python train_harvestrun_gemma.py --task functiongemma        # or gemma4_e2b_vision / all

Adapted from the pipeline Vinny shared. The tool schemas and target outputs MATCH THE APP's zod
schemas in src/domain/ai/voice-tools.ts (order_number / weight_lbs / crates / temperature_f ...), and the
target format is {"name": ..., "arguments": {...}}, the contract HarvestRunGemma.callTool returns.
A model trained on different field names would produce calls the app rejects.

Replace the synthetic samples with real data before production:
  * voice: export accepted rows from ai_decision_logs where feature = 'voice_command'
    (input_summary->>'transcript' -> output) and add hand-written edge cases (accents, fractions, noise).
  * vision: hundreds of real labeled cooler / ice-pack / sealed-label / crushed-crate photos.
"""
import argparse
import json
import os
from pathlib import Path
from typing import Any, Dict, List

import torch
from datasets import Dataset
from PIL import Image, ImageDraw
from trl import SFTConfig, SFTTrainer
from unsloth import FastLanguageModel, FastVisionModel

# --- Tool schemas: keep in sync with src/domain/ai/voice-tools.ts -------------------------------
TASK_TYPES = ["harvest", "packing", "livestock_prep", "hybrid_pick_deliver"]
HARVESTRUN_TOOLS: List[Dict[str, Any]] = [
    {"name": "finalize_order_weight",
     "description": "Farmer: record the final weight of a weighed order, charge it and mark it ready for pickup",
     "parameters": {"type": "object", "properties": {
         "order_number": {"type": "integer", "description": "The order number the farmer says, e.g. 104"},
         "weight_lbs": {"type": "number", "description": "Final packed weight in pounds"},
         "item_hint": {"type": "string", "description": "Item name when the order has several weighed items"},
         "generate_pickup_code": {"type": "boolean"},
         "package_count": {"type": "integer", "description": "Number of sealed packages going out, e.g. 2"},
         "holding_temp_f": {"type": "number", "description": "Cold-storage holding temperature the farmer read, in Fahrenheit"}},
         "required": ["order_number", "weight_lbs"]}},
    {"name": "log_harvest_crates",
     "description": "Gig worker: add crates picked to the current farm shift",
     "parameters": {"type": "object", "properties": {"crates": {"type": "integer"}}, "required": ["crates"]}},
    {"name": "post_urgent_shift",
     "description": "Farmer: post an urgent farm shift that starts soon",
     "parameters": {"type": "object", "properties": {
         "task_type": {"type": "string", "enum": TASK_TYPES},
         "workers": {"type": "integer"}, "hours": {"type": "number"},
         "pay_type": {"type": "string", "enum": ["hourly", "per_crate"]},
         "rate_dollars": {"type": "number"}, "start_in_minutes": {"type": "integer"}, "title": {"type": "string"}},
         "required": ["task_type"]}},
    {"name": "verify_cold_chain_temp",
     "description": "Gig worker: log the cooler temperature for the current pickup",
     "parameters": {"type": "object", "properties": {
         "order_number": {"type": "integer"}, "temperature_f": {"type": "number"}},
         "required": ["temperature_f"]}},
]

VOICE_COMMAND_SAMPLES = [
    ("Mark Shepherd order 104 at 5.6 pounds and generate pickup code.",
     {"name": "finalize_order_weight", "arguments": {"order_number": 104, "weight_lbs": 5.6, "generate_pickup_code": True}}),
    ("Order 104 sealed at 5.6 pounds, two packages, holding at 36 degrees. Generate the pickup QR.",
     {"name": "finalize_order_weight", "arguments": {"order_number": 104, "weight_lbs": 5.6, "package_count": 2, "holding_temp_f": 36, "generate_pickup_code": True}}),
    ("Weighed goat order 112 at six and a quarter pounds.",
     {"name": "finalize_order_weight", "arguments": {"order_number": 112, "weight_lbs": 6.25, "generate_pickup_code": True}}),
    ("Order 118, the lamb chops came to 3.8 pounds.",
     {"name": "finalize_order_weight", "arguments": {"order_number": 118, "weight_lbs": 3.8, "item_hint": "lamb chops", "generate_pickup_code": True}}),
    ("Log 14 crates of strawberries.", {"name": "log_harvest_crates", "arguments": {"crates": 14}}),
    ("Add nine more crates.", {"name": "log_harvest_crates", "arguments": {"crates": 9}}),
    ("Need two pickers for four hours right now at 18 bucks an hour.",
     {"name": "post_urgent_shift", "arguments": {"task_type": "harvest", "workers": 2, "hours": 4, "pay_type": "hourly", "rate_dollars": 18, "start_in_minutes": 15}}),
    ("Post a packing shift in two hours, three dollars a crate.",
     {"name": "post_urgent_shift", "arguments": {"task_type": "packing", "workers": 1, "hours": 4, "pay_type": "per_crate", "rate_dollars": 3, "start_in_minutes": 120}}),
    ("Cooler is at 36.5 degrees for order 109.",
     {"name": "verify_cold_chain_temp", "arguments": {"order_number": 109, "temperature_f": 36.5}}),
    ("Thermometer reads 38.", {"name": "verify_cold_chain_temp", "arguments": {"temperature_f": 38}}),
]


def build_functiongemma_dataset(tokenizer: Any, repeats: int = 40) -> Dataset:
    system_msg = ("You turn a farm worker's spoken command into exactly one tool call. Use only the numbers that were said. "
                  "Reply with JSON {\"name\": ..., \"arguments\": {...}} using one of these tools:\n" + json.dumps(HARVESTRUN_TOOLS))
    rows = []
    for _ in range(repeats):
        for utterance, call in VOICE_COMMAND_SAMPLES:
            messages = [{"role": "system", "content": system_msg}, {"role": "user", "content": utterance},
                        {"role": "assistant", "content": json.dumps(call)}]
            rows.append({"text": tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=False)})
    return Dataset.from_list(rows)


def train_functiongemma(model_name="unsloth/functiongemma-270m-it", output_dir="./outputs/functiongemma-270m-harvestrun",
                        gguf_dir="./exports/functiongemma-270m-gguf", max_seq_length=2048, max_steps=120) -> None:
    model, tokenizer = FastLanguageModel.from_pretrained(model_name=model_name, max_seq_length=max_seq_length, dtype=None, load_in_4bit=True)
    model = FastLanguageModel.get_peft_model(model, r=16, lora_alpha=32, lora_dropout=0.0, bias="none",
                                             target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
                                             use_gradient_checkpointing="unsloth", random_state=3407)
    use_bf16 = torch.cuda.is_available() and torch.cuda.is_bf16_supported()
    trainer = SFTTrainer(model=model, tokenizer=tokenizer, train_dataset=build_functiongemma_dataset(tokenizer),
                         dataset_text_field="text", max_seq_length=max_seq_length,
                         args=SFTConfig(per_device_train_batch_size=4, gradient_accumulation_steps=4, warmup_steps=10, max_steps=max_steps,
                                        learning_rate=2e-4, fp16=not use_bf16, bf16=use_bf16, logging_steps=15, optim="adamw_8bit",
                                        weight_decay=0.01, lr_scheduler_type="linear", seed=3407, output_dir=output_dir, report_to="none"))
    trainer.train()
    model.save_pretrained(f"{output_dir}_lora")
    Path(gguf_dir).mkdir(parents=True, exist_ok=True)
    # GGUF serves through Ollama (`ollama create harvestrun-functiongemma -f Modelfile`), then set AI_MODEL_TOOLS.
    # On-device LiteRT needs a separate .litertlm conversion with Google AI Edge tooling.
    model.save_pretrained_gguf(gguf_dir, tokenizer, quantization_method="q8_0")


def create_placeholder_cooler_images(img_dir: Path) -> Dict[str, Path]:
    """Synthetic smoke-test images only. Replace with real labeled photos."""
    img_dir.mkdir(parents=True, exist_ok=True)
    paths = {}
    for fname, color, label in [("valid_cooler.jpg", (22, 101, 52), "INSULATED COOLER + ICE PACKS - SEALED GOAT CUTS"),
                                ("missing_cooler.jpg", (153, 27, 27), "OPEN TRUNK - NO INSULATED COOLER"),
                                ("damaged_produce.jpg", (180, 83, 9), "CRUSHED BERRY CRATE")]:
        p = img_dir / fname
        if not p.exists():
            img = Image.new("RGB", (640, 480), color=color)
            ImageDraw.Draw(img).text((60, 220), label, fill=(255, 255, 255))
            img.save(p)
        paths[fname] = p
    return paths


def train_gemma4_e2b_vision(model_name="unsloth/gemma-4-E2B-it", output_dir="./outputs/gemma4-e2b-cooler-vision", max_seq_length=2048, max_steps=90) -> None:
    bf16 = torch.cuda.is_available() and torch.cuda.is_bf16_supported()
    model, tokenizer = FastVisionModel.from_pretrained(model_name=model_name, max_seq_length=max_seq_length,
                                                       dtype=torch.bfloat16 if bf16 else None, load_in_4bit=True)
    model = FastVisionModel.get_peft_model(model, r=16, lora_alpha=32, lora_dropout=0.0, bias="none", finetune_vision_layers=True,
                                           finetune_language_layers=True, finetune_attention_modules=True, finetune_mlp_modules=True, random_state=3407)
    imgs = create_placeholder_cooler_images(Path("./data/cooler_photos"))
    # Same output contract the app validates (crossCheckSchema in src/domain/pickup.ts). The app
    # puts the manifest from the pickup QR into the prompt; keep that context in the training prompt.
    prompt = ("You verify a courier's pickup photo against the farm's sealed manifest for order ORD-104. Expected: label ear tag #G-104 "
              "or ORD-104; 2 sealed package(s); packages inside an open insulated cooler with ice packs. Reply with JSON only: "
              '{"manifest_match": boolean, "ocr_tag_matched": boolean, "detected_package_count": integer, "cooler_and_ice_verified": boolean, '
              '"seal_intact": boolean, "confidence": number 0-1, "discrepancies": string[], "label_text": string}.')
    examples = [
        (imgs["valid_cooler.jpg"], {"manifest_match": True, "ocr_tag_matched": True, "detected_package_count": 2, "cooler_and_ice_verified": True,
                                    "seal_intact": True, "confidence": 0.96, "discrepancies": [], "label_text": "ORD-104 #G-104"}),
        (imgs["missing_cooler.jpg"], {"manifest_match": False, "ocr_tag_matched": True, "detected_package_count": 2, "cooler_and_ice_verified": False,
                                      "seal_intact": True, "confidence": 0.94, "discrepancies": ["No insulated cooler visible for a cold-chain order"], "label_text": "ORD-104"}),
        (imgs["damaged_produce.jpg"], {"manifest_match": False, "ocr_tag_matched": False, "detected_package_count": 1, "cooler_and_ice_verified": True,
                                       "seal_intact": False, "confidence": 0.91, "discrepancies": ["Only 1 of 2 packages", "Torn seal on the visible package"], "label_text": ""}),
    ]
    convos = [{"messages": [{"role": "user", "content": [{"type": "image", "image": str(p)}, {"type": "text", "text": prompt}]},
                            {"role": "assistant", "content": [{"type": "text", "text": json.dumps(t)}]}]}
              for _ in range(30) for p, t in examples]
    FastVisionModel.for_training(model)
    trainer = SFTTrainer(model=model, tokenizer=tokenizer, train_dataset=Dataset.from_list(convos),
                         args=SFTConfig(per_device_train_batch_size=2, gradient_accumulation_steps=4, warmup_steps=5, max_steps=max_steps,
                                        learning_rate=1.5e-4, bf16=bf16, fp16=not bf16, logging_steps=10, optim="adamw_8bit",
                                        weight_decay=0.01, lr_scheduler_type="linear", seed=3407, output_dir=output_dir,
                                        report_to="none", remove_unused_columns=False))
    trainer.train()
    model.save_pretrained(f"{output_dir}_lora")
    tokenizer.save_pretrained(f"{output_dir}_lora")


def main() -> None:
    ap = argparse.ArgumentParser(description="Fine-tune HarvestRun Gemma models with Unsloth QLoRA")
    ap.add_argument("--task", choices=["functiongemma", "gemma4_e2b_vision", "all"], default="functiongemma")
    ap.add_argument("--steps", type=int, default=120)
    args = ap.parse_args()
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    if args.task in ("functiongemma", "all"):
        train_functiongemma(max_steps=args.steps)
    if args.task in ("gemma4_e2b_vision", "all"):
        train_gemma4_e2b_vision(max_steps=min(args.steps, 90))


if __name__ == "__main__":
    main()
