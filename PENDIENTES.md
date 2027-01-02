# Pendientes del visor

Lista viva. Lo de arriba es lo próximo; lo de abajo, ideas para más adelante.
Cuando algo se hace, se borra de acá: el historial queda en los commits.

## En curso

_nada abierto: la concentración de riesgo se hizo el 1-ene-2027 (columna
riesgo, papeles efectivos y bloques correlacionados)._

## Pedido por Rafa (1-ene-2027)

### Más opciones de dibujo

Hoy hay nueve: tendencia, rayo, horizontal, vertical, caja, canal, canal de
precio, Fibonacci y línea de precio. Además: imán, deshacer y borrar todo.

Para sumar (todos existen en KLineChart, es sobre todo UI):

- **Rayo horizontal** (`horizontalRayLine`): desde un punto hacia la derecha.
  Es la marca más usada para "soporte desde acá en adelante".
- **Segmento horizontal** (`horizontalSegment`): de acá hasta allá, sin flecha.
- **Flecha** (`arrow`): para señalar un suceso en el gráfico.
- **Texto libre** (`simpleAnnotation`) y **etiqueta con precio** (`simpleTag`).
- **Medir** (regla): distancia en % y en ruedas entre dos puntos.
- **Fibonacci por tramo** (`fibonacciSegment`, hoy solo está el global).
- **Elipse / triángulo / curva a mano** para zonas redondas y trazos libres.
- **Duplicar un dibujo** y **ocultar todos sin borrarlos**.
- Recordar el estilo por herramienta (hoy el estilo se elige global).

### Más indicadores

Hoy hay cinco: medias (TEMA 23/77 y EMA 50/200), RSI 5/14/21, MACD, Konkorde
y CCL del CEDEAR.

Para sumar:

- **Bollinger** y **Keltner** (volatilidad alrededor del precio).
- **ATR**: el que hace falta para poner stops con criterio.
- **Volumen con su media** (hoy el volumen se ve sin referencia).
- **Donchian** (máximos y mínimos de N ruedas: rupturas).
- **Estocástico** y **ADX** (fuerza de tendencia).
- **Ichimoku**, si se quiere la nube completa.
- **Períodos configurables**: hoy las medias y el RSI están fijos en el código.
  Poder editarlos (23/77, 50/200, 5/14/21) es tan valioso como sumar diez
  indicadores nuevos.
- **Mover y ocultar paneles** sin apagar el indicador.

## Concentración de riesgo (hecho el 1-ene-2027, falta afinar)

- **Ventana y umbral configurables**: hoy están fijos en el código
  (`DIAS_RIESGO = 252` y `CORR_BLOQUE = 0.55`). Para otro usuario del repo
  puede no ser lo que quiere: conviene exponerlos en la tarjeta.
- **Cobertura**: si faltan series de precios, el cálculo cubre solo una parte
  de la cartera. Ya se avisa en la línea de resumen; falta que se pueda ver
  qué papeles quedaron fuera.

## Otros pendientes ya anotados

- **Depósitos y retiros reales**: hoy "aportes" es compra − venta, no un
  movimiento de caja. Necesita una tabla `movimientos` (fecha, monto, signo).
- **Diferencia de ~US$ 630** entre la tabla de cartera y la serie histórica
  (precios y horarios distintos). Anotada, sin resolver.
