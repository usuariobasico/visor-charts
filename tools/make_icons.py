#!/usr/bin/env python3
"""Genera los iconos de la app (PWA) sin dependencias más allá de Pillow.

    python3 tools/make_icons.py

Escribe en public/icons/:
  icon-192.png, icon-512.png        uso general (manifest)
  icon-maskable-512.png             Android recorta a su forma: el dibujo va
                                    dentro de la zona segura del 80%
  apple-touch-icon.png (180)        iOS no soporta transparencia ni máscara
  favicon-32.png

La idea del dibujo: cuatro velas y una línea, sobre fondo oscuro. Nada de
texto: a 48 px un texto es una mancha.
"""
from PIL import Image, ImageDraw

FONDO = (11, 15, 22, 255)
GRILLA = (22, 29, 41, 255)
VERDE = (38, 166, 154, 255)
ROJO = (239, 83, 80, 255)
LINEA = (240, 180, 41, 255)


def dibujar(lado, margen_rel=0.0, redondeo_rel=0.22):
    """Dibuja el icono en un cuadrado de `lado` px.

    `margen_rel` achica el dibujo hacia el centro (para la versión maskable).
    """
    esc = 4  # se dibuja 4x y se reduce: bordes limpios sin antialias manual
    n = lado * esc
    img = Image.new('RGBA', (n, n), FONDO)
    d = ImageDraw.Draw(img)

    # grilla tenue, como el fondo del gráfico
    paso = n / 8
    for i in range(1, 8):
        x = int(i * paso)
        d.line([(x, 0), (x, n)], fill=GRILLA, width=max(1, n // 512))
        d.line([(0, x), (n, x)], fill=GRILLA, width=max(1, n // 512))

    zona = 1 - 2 * margen_rel          # lado útil del dibujo
    orig = margen_rel * n
    u = n * zona                       # ancho del área de dibujo

    def X(f):
        return orig + f * u

    def Y(f):
        return orig + f * u

    velas = [
        # (centro x, apertura y, cierre y, mecha arriba y, mecha abajo y, color)
        (0.20, 0.62, 0.44, 0.36, 0.70, VERDE),
        (0.40, 0.50, 0.30, 0.24, 0.58, VERDE),
        (0.60, 0.34, 0.42, 0.28, 0.50, ROJO),
        (0.80, 0.30, 0.16, 0.11, 0.36, VERDE),
    ]
    ancho = 0.16 * u
    mecha = max(2 * esc, 0.018 * u)

    for cx, ya, yc, ysup, yinf, col in velas:
        x = X(cx)
        d.line([(x, Y(ysup)), (x, Y(yinf))], fill=col, width=int(mecha))
        x0, x1 = x - ancho / 2, x + ancho / 2
        y0, y1 = min(Y(ya), Y(yc)), max(Y(ya), Y(yc))
        d.rectangle([x0, y0, x1, y1], fill=col)

    # línea que cruza, por debajo de las velas no; encima sí, es una tendencia
    pts = [(X(0.10), Y(0.72)), (X(0.34), Y(0.55)), (X(0.56), Y(0.60)),
           (X(0.72), Y(0.40)), (X(0.92), Y(0.22))]
    d.line(pts, fill=LINEA, width=int(max(3 * esc, 0.022 * u)), joint='curve')

    img = img.resize((lado, lado), Image.LANCZOS)

    if redondeo_rel:
        # esquinas redondeadas sólo en las versiones que no son maskable
        mascara = Image.new('L', (lado, lado), 0)
        ImageDraw.Draw(mascara).rounded_rectangle(
            [0, 0, lado - 1, lado - 1], radius=int(lado * redondeo_rel), fill=255)
        salida = Image.new('RGBA', (lado, lado), (0, 0, 0, 0))
        salida.paste(img, (0, 0), mascara)
        return salida
    return img


def main():
    import pathlib
    destino = pathlib.Path(__file__).resolve().parent.parent / 'public' / 'icons'
    destino.mkdir(parents=True, exist_ok=True)

    dibujar(192).save(destino / 'icon-192.png')
    dibujar(512).save(destino / 'icon-512.png')
    # maskable: Android recorta círculo o squircle; el dibujo entra al 80%
    dibujar(512, margen_rel=0.10, redondeo_rel=0).save(destino / 'icon-maskable-512.png')
    # iOS: sin alfa (si tiene transparencia, lo pinta de negro)
    apple = dibujar(180, margen_rel=0.04, redondeo_rel=0)
    apple.convert('RGB').save(destino / 'apple-touch-icon.png')
    dibujar(32).save(destino / 'favicon-32.png')
    print('iconos en', destino)


if __name__ == '__main__':
    main()
