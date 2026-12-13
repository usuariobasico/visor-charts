# Demo estática

Un visor que funciona **sin backend**: las velas y el CCL se hornean a JSON y el
navegador los sirve desde archivos. Sirve para un Space estático de Hugging Face,
GitHub Pages o cualquier hosting de archivos — todos gratis y sin dormir.

## Cómo se arma

Con el visor corriendo en el puerto 8791:

```bash
python3 deploy/static/bake.py --api http://127.0.0.1:8791 --out dist
```

Queda en `dist/`:

```
dist/
├── index.html · app.js · styles.css · klinecharts.min.js
├── demo-shim.js          ← intercepta /api/* y lee los JSON
└── demo-data/
    ├── bars/<TICKER>.json     serie diaria de 5 años (el shim recorta y agrega)
    ├── ccl/<TICKER>.json      CCL del CEDEAR y referencia de mercado
    ├── earnings/ precalc/     fechas de balances y señales
    └── listas.json · nombres.json · inicio.json · manifest.json
```

Para rehacer sólo la parte visual (sin volver a bajar velas):

```bash
python3 deploy/static/bake.py --reusar-datos --out dist
```

## Qué no trae, a propósito

- **Operaciones, costo de cartera y dibujos guardados.** La demo se sirve vacía
  en esos endpoints: no puede filtrar datos de nadie.
- **Velas intradía (1h / 3h).** Necesitan Python en vivo; el shim desactiva esos
  botones y lo dice en el title.
- **Búsqueda de todo el mercado.** Sólo busca entre los tickers horneados.

## Publicar en Hugging Face (Space estático, gratis)

1. Crear el Space en <https://huggingface.co/new-space> con SDK **Static**.
2. Subir el contenido de `dist/` (no la carpeta, los archivos) al repo del Space:

```bash
cd dist
git init -b main
git add -A
git commit -m "demo estática"
git remote add origin https://huggingface.co/spaces/<usuario>/<nombre>
git push -u origin main
```

El README del Space (`README.md` con frontmatter `sdk: static`) no viaja en
`dist/`; conviene agregarlo a mano en el repo del Space o copiarlo desde
`deploy/huggingface/README.md` cambiando `sdk: docker` por `sdk: static` y
quitando `app_port`.

## Publicar en GitHub Pages

```bash
cd dist
git init -b gh-pages
git add -A && git commit -m "demo estática"
git push -f <remote> gh-pages
```

Y en el repo: Settings → Pages → rama `gh-pages`, carpeta raíz.

## Regenerar

Los datos son una foto. Para actualizarlos, volver a correr `bake.py` y pushear.
Se puede automatizar con cron semanal contra el visor local:

```cron
0 7 * * 1  cd /home/rafa/proyectos/visor-charts && python3 deploy/static/bake.py --out dist && (cd dist && git add -A && git commit -m "datos $(date +%F)" && git push)
```
