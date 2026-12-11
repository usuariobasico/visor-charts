#!/usr/bin/env bash
# Arma un Space de Hugging Face con la demo del visor y lo sube.
#
#   1) creá el Space en https://huggingface.co/new-space  (SDK: Docker, plantilla en blanco)
#   2) exportá el token:   export HF_TOKEN=hf_...
#   3) corré:              deploy/huggingface/subir.sh <usuario>/<nombre-del-space>
#
# El Space no guarda nada: los datos van a /tmp y se pierden en cada reinicio.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DESTINO="${1:-}"
if [ -z "$DESTINO" ]; then
  echo "uso: $0 <usuario>/<space>" >&2
  exit 1
fi
if [ -z "${HF_TOKEN:-}" ]; then
  echo "falta HF_TOKEN (Settings → Access Tokens en huggingface.co)" >&2
  exit 1
fi

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# Sólo lo que la demo necesita: nada de operaciones, dibujos ni cartera.
cd "$REPO"
cp Dockerfile.demo "$STAGE/Dockerfile"
cp package.json server.js store.js LICENSE "$STAGE/"
cp deploy/huggingface/README.md "$STAGE/README.md"
cp -r python public docs licenses "$STAGE/"
mkdir -p "$STAGE/data"
cp data/watchlists.example.json data/cedears.json "$STAGE/data/"

# Un .dockerignore dentro del Space: la carpeta data ya viene filtrada, pero
# así el contexto de build es chico.
cat > "$STAGE/.dockerignore" <<'EOF'
.git
node_modules
*.log
*.bak*
EOF

cd "$STAGE"
git init -q -b main
git add -A
git -c user.name="visor-charts" -c user.email="visor@localhost" commit -q -m "demo: visor de gráficos para Hugging Face Spaces"

# El token va en la URL del push y no se imprime.
git push -q "https://usuario:${HF_TOKEN}@huggingface.co/spaces/${DESTINO}" main

echo "listo: https://huggingface.co/spaces/${DESTINO}"
