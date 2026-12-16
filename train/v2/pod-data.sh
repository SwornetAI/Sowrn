#!/bin/bash
# Fetch the v0.2 source datasets on the training machine and rebuild the
# corpus there (same files, same byte ranges as data/v2/raw locally).
set -e
cd /workspace/seed/proj
mkdir -p data/v2/raw
HF=https://huggingface.co/datasets
cd data/v2/raw
curl -sSfL -o dolly.jsonl $HF/databricks/databricks-dolly-15k/resolve/main/databricks-dolly-15k.jsonl &
curl -sSfL -o oasst1.trees.jsonl.gz $HF/OpenAssistant/oasst1/resolve/main/2023-04-12_oasst_ready.trees.jsonl.gz &
curl -sSfL -o simplewiki.parquet $HF/wikimedia/wikipedia/resolve/main/20231101.simple/train-00000-of-00001.parquet &
curl -sSfL -r 0-734003199 -o tinystories.txt $HF/roneneldan/TinyStories/resolve/main/TinyStoriesV2-GPT4-train.txt &
wait
ls -l
cd /workspace/seed/proj
pip install -q --require-hashes -r train/requirements-pod.txt
python train/v2/build_corpus.py
python -c "import json;print(json.load(open('data/v2/sources.json'))['sha256'])"
