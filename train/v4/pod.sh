#!/bin/bash
# Build the v4 training data on the GPU machine. The project sits in
# /workspace/seed/proj (train/v2/pod-data.sh expects that path).
# Output: data/v4/tokens.bin, val.bin, val-web.bin, tokenizer.json and the
# source records next to them.
set -e
cd /workspace/seed/proj
pip install -q --require-hashes -r train/requirements-pod.txt
mkdir -p data/v4
python train/v4/fineweb.py > data/v4/fineweb.log 2>&1 &
WEB=$!
bash train/v2/pod-data.sh > data/v4/v2data.log 2>&1
wait $WEB
python train/v4/bpe4.py
echo DATA_READY
