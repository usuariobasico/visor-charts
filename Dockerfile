# Visor de gráficos — imagen única, sin build de frontend.
# Node 22 (necesita node:sqlite) + python3 con yfinance para las velas
# horarias y los cierres en pesos de los CEDEARs.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    VISOR_DATA=/app/data \
    PORT=3000

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages yfinance \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Sin dependencias npm: el servidor usa sólo módulos de Node.
COPY package.json server.js store.js ./
COPY python ./python
COPY public ./public
COPY data/watchlists.example.json ./data/watchlists.example.json
# tabla pública de ratios de CEDEARs (BYMA): sin esto el CCL queda apagado
COPY data/cedears.json ./data/cedears.json
COPY docs ./docs
COPY licenses ./licenses
COPY README.md LICENSE ./

RUN mkdir -p /app/data
VOLUME ["/app/data"]

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/symbols').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
