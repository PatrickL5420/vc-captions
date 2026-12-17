#!/usr/bin/env bash
# Downloads a model for the sherpa-onnx engine into ./models.
#   ./download-model.sh                                   the standard English speech model
#   ./download-model.sh sherpa-onnx-online-punct-en-2024-08-06   the punctuation model
#   ./download-model.sh sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25   English, best
#   ./download-model.sh sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8   accurate finals (Parakeet)
# Other streaming models: https://k2-fsa.github.io/sherpa/onnx/pretrained_models/online-transducer/index.html
set -euo pipefail
cd "$(dirname "$0")"
MODEL="${1:-sherpa-onnx-streaming-zipformer-en-2023-06-26}"
case "$MODEL" in
  *punct*) RELEASE=punctuation-models ;;
  *) RELEASE=asr-models ;;
esac
mkdir -p models
if [ -d "models/$MODEL" ]; then
  echo "models/$MODEL already exists"
  exit 0
fi
curl -fL --progress-bar -o "models/$MODEL.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/$RELEASE/$MODEL.tar.bz2"
tar xjf "models/$MODEL.tar.bz2" -C models
rm "models/$MODEL.tar.bz2"
echo "Model ready: models/$MODEL"
