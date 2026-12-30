# Visor de gráficos

*Read in [English](README.md).*

Visor de gráficos de acciones, cripto y futuros que corre en tu propia máquina.
Sin cuenta, sin límites de dibujos, sin dependencias de Node: sólo `node` y un
archivo SQLite que se crea solo.

Nació como reemplazo de las herramientas que te cobran por dibujar líneas. Hoy
tiene tres partes: el **gráfico** (velas, indicadores, dibujos), una **portada de
listas** que muestra en qué dirección se mueve cada sector y un **libro de
operaciones** opcional para ver tu costo promedio sobre el gráfico.

![Portada de listas](docs/portada.png)

## Qué trae

**Gráfico**
- Velas de 1h, 3h, 1d, 1s (semana), 1m (mes) y 1a (año); rangos de 3M a MAX.
- Medias (5/10/20/30/50/60/100/200), TEMA 77, bandas, volumen y RSI 5/14/21.
- Indicador **Konkorde** (Blai5) con patrones (primavera, arpón, pánico, espejo,
  abrazo del oso) y carteles BULL/BEAR.
- Indicador de **CCL implícito del CEDEAR**: compara el precio local del papel
  contra el de Wall Street. La leyenda del panel muestra el precio del CEDEAR en
  pesos y a qué precio quedaría con el **CCL promedio del mercado** (mediana del
  CCL implícito de una canasta de papeles de volumen, recalculada en vivo
  durante la rueda), más el CCL del papel y las dos patas del cálculo.
- **Marcas de tus operaciones** sobre el gráfico (compra/venta): al pasar el
  mouse por una marca se ve la cantidad, el precio por unidad y el monto total.
- Dibujos ilimitados: tendencia, rayo, horizontal, vertical, caja, canal, fibo.
  Se guardan por ticker y sobreviven al reinicio.
- Pan y zoom **anclado al cursor**: la vela que tenés bajo el puntero se queda
  donde está, no se escapa hacia la izquierda. Vista móvil y tema oscuro.

**Portada de listas**
- Una tarjeta por sector con la variación **mediana** de día, 5 ruedas y 1 mes,
  y una tira de papeles pintada según cuánto se movió cada uno.
- Ordenar por día, 5 ruedas, 1 mes, capitalización, **volumen operado** o nombre.
- Arrastrar listas y papeles a mano; el orden queda guardado en el servidor.
- Listas de cripto y futuros incluidas, con el volumen pasado a dólares.

**Datos**
- Fuente primaria StockAnalysis, después Nasdaq y como respaldo Yahoo Finance.
- Caché en SQLite (`data/velas.db`): cada ticker se baja una vez y se actualiza
  sólo la rueda que falta.
- Cripto y futuros se piden siempre a Yahoo, que es la única fuente con volumen
  confiable para esos instrumentos.

## Arrancar

Requiere **Node 22.5 o superior** (usa `node:sqlite`, sin compilar nada).

```bash
git clone https://github.com/USUARIO/visor-charts.git
cd visor-charts
npm start
# http://localhost:8787
```

La primera vez se copia `data/watchlists.example.json` a `data/watchlists.json`
con doce listas de ejemplo. Editalas desde la portada, no hace falta tocar código.

### Docker

```bash
docker compose up -d
# http://127.0.0.1:3000
```

La imagen agrega `python3` y `yfinance`, que el servidor usa para las velas
horarias, los precios en pesos de los CEDEARs y el calendario de balances. Los
datos viven en el volumen `visor-data`: si lo borrás, la app rearma su caché.

### Configuración

Todo por variables de entorno (ver `.env.example`):

| Variable | Para qué |
|---|---|
| `PORT` | puerto HTTP (8787) |
| `VISOR_DATA` | carpeta de datos: velas, dibujos, caché, listas |
| `LISTAS_FILE` | JSON de listas de seguimiento |
| `MONITOR_API` | opcional: monitor propio que exponga `/api/data` |
| `CARTERA_API` / `CARTERA_DATA` | opcional: libro de operaciones y ratios de CEDEARs |
| `SEC_UA` | contacto para las consultas a SEC EDGAR |

Sin `MONITOR_API` ni `CARTERA_API` el visor funciona igual: la portada calcula
las variaciones con las velas guardadas y el libro de operaciones queda vacío.

### Servicio (systemd de usuario)

```ini
[Unit]
Description=Visor de graficos

[Service]
ExecStart=/usr/bin/node /ruta/visor-charts/server.js
Restart=always
Environment=PORT=8787

[Install]
WantedBy=default.target
```

## Cómo está armado

```
server.js          servidor HTTP, fuentes de datos, endpoints, dibujos
store.js           SQLite de velas (node:sqlite) y cálculos de ventanas/volumen
public/            front: index.html, app.js, styles.css (sin build, sin framework)
python/            bajadas auxiliares de intraday y earnings
```

El front no tiene bundler: se sirve tal cual. Los gráficos se dibujan con
[KLineChart](https://github.com/klinecharts/KLineChart) (incluido en `public/`).

## Limitaciones conocidas

- Yahoo tiene series de volumen rotas para algunos futuros (plata, cobre,
  platino): el visor detecta la inconsistencia y muestra sólo el día.
- No hay autenticación: está pensado para correr en localhost o en tu red. Si lo
  exponés a internet, ponelo detrás de un proxy con contraseña.
- Sin tests automáticos. Las pruebas se hacen a mano contra datos reales.

## Aviso

Los datos vienen de fuentes públicas y gratuitas (Yahoo, Nasdaq, StockAnalysis,
SEC) que pueden cambiar o romperse sin aviso. No es asesoramiento financiero.

## Licencia

MIT.
