#!/usr/bin/env bash
# Downloads a streaming English model for the sherpa-onnx engine into ./models.
# Other streaming models: https://k2-fsa.github.io/sherpa/onnx/pretrained_models/online-transducer/index.html
set -euo pipefail
cd "$(dirname "$0")"
MODEL="${1:-sherpa-onnx-streaming-zipformer-en-2023-06-26}"
mkdir -p models
if [ -d "models/$MODEL" ]; then
  echo "models/$MODEL already exists"
  exit 0
fi
curl -fL --progress-bar -o "models/$MODEL.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$MODEL.tar.bz2"
tar xjf "models/$MODEL.tar.bz2" -C models
rm "models/$MODEL.tar.bz2"
echo "Model ready: models/$MODEL"
