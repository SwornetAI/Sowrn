#!/bin/bash
# Stage 2 of v4: teach the pretrained 100M model to answer questions and to
# know crypto, with the v0.3 data mix (train/v3/build.py) re-tokenized for the
# v4 tokenizer, plus a replay slice of the v4 pretraining text.
# Run from /workspace/seed/proj after run-pre has finished.
set -e
cd /workspace/seed/proj
CFG='{"vocab":16384,"dim":768,"layers":12,"heads":12,"ffn":2048}'
STEP=$(python -c "import json;print(json.load(open('run-pre/latest.json'))['step'])")
SFT_DATA=${SFT_DATA:-data/v4/sft}
SFT_OUT=${SFT_OUT:-run-sft}
BASE_DIR=data/v4 OUT_DIR=$SFT_DATA PARENT_VERSION=v4-pretrain REPLAY_TOKENS=${REPLAY_TOKENS:-40000000} \
  python train/v3/build.py
cp data/v4/val.bin data/v4/val-web.bin $SFT_DATA/
# General Q&A (train/v4/instruct.py), appended INSTRUCT_REPEAT times; training samples random windows.
for _ in $(seq 1 ${INSTRUCT_REPEAT:-0}); do cat data/v4/instruct.bin >> $SFT_DATA/tokens.bin; done
python train/v2/train.py --data $SFT_DATA --out $SFT_OUT --init run-pre/params-$STEP.bin --cfg "$CFG" \
  --batch 64 --lr ${SFT_LR:-1.5e-4} --steps ${SFT_STEPS:-3000} --compile --save-every ${SFT_STEPS:-3000} \
  --val val.bin,val-web.bin,val-crypto.bin
echo SFT_DONE
