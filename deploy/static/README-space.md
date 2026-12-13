---
title: Visor de gráficos
emoji: 📈
colorFrom: indigo
colorTo: blue
sdk: static
pinned: false
license: mit
short_description: Velas, dibujos y CCL de CEDEARs, en una demo estática
---

# Visor de gráficos — demo estática

Velas diarias de cinco años, medias, RSI, Konkorde y el **CCL implícito de los
CEDEARs** contra una referencia de mercado. Todo servido como archivos: no hay
backend, no hay base de datos y no hay datos de nadie.

Es una **foto**: los datos corresponden a la última rueda al momento de hornear
el sitio. La app real, con datos en vivo, se corre en dos comandos desde el
repositorio: <https://github.com/usuariobasico/visor-charts>.

## Qué se puede probar

- **Gráfico** con rangos de 3 meses a 5 años, velas diarias, semanales, mensuales y anuales.
- **Dibujos**: línea de tendencia, Fibonacci, rectángulo y cruz (dos clics, no arrastrar).
- **Indicadores**: medias, RSI 5/14/21, MACD, Konkorde, patrones y CCL del CEDEAR.
- **Listas** temáticas con la variación mediana del día, de la semana y del mes.

## Qué no va

- Velas intradía (1h / 3h): requieren datos en vivo, y acá no hay servidor.
- Guardar dibujos o editar listas: se puede hacer, pero no persiste.
- Operaciones y cartera: van vacías a propósito.

## Cómo se regenera

Desde el repo, con el visor local corriendo:

```bash
python3 deploy/static/bake.py --api http://127.0.0.1:8791 --out dist
```
