---
title: Visor de gráficos
emoji: 📈
colorFrom: indigo
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
license: mit
short_description: Velas, dibujos y CCL de CEDEARs, sin registro
---

# Visor de gráficos — demo pública

Demo del [visor de gráficos](https://github.com/usuariobasico/visor-charts): velas
diarias y horarias, herramientas de dibujo y el CCL implícito de los CEDEARs
contra una referencia de mercado.

Es una demo, no tu instalación: cada vez que el Space se reinicia se pierden los
dibujos y las listas. Para uso propio, corré la imagen normal (`Dockerfile`) y
montá un volumen en `/app/data`.

## Qué se puede probar

- **Gráfico** con velas diarias y horarias de acciones y CEDEARs.
- **Dibujos**: línea de tendencia, Fibonacci, rectángulo y cruz (dos clics, no arrastrar).
- **CCL del CEDEAR** en el panel inferior: el implícito del papel contra la
  mediana de diez papeles líquidos.
- **Listas** de seguimiento con los tickers de ejemplo.

## Qué no va

- Las secciones que dependen de datos privados (operaciones, cartera) quedan
  vacías a propósito: la demo no trae datos de nadie.
- Los precios salen de Yahoo Finance vía una IP compartida; si rate-limita, los
  gráficos pueden tardar o no cargar. La caché en `/tmp` mitiga el problema
  después de la primera consulta.

## Cómo se armó

El Space usa `Dockerfile.demo` del repo (puerto 7860, datos en `/tmp`, usuario
1000). Script de armado: `deploy/huggingface/subir.sh`.
