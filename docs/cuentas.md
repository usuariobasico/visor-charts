# Carteras y cuentas: cómo se identifican

> Auditoría del 2026-12-31. Explica cómo está modelada hoy la cartera, qué estaba
> mal y cuál es el estándar que sigue el proyecto desde ahora. Si vas a clonar
> esto para tus propias cuentas, leé la sección **Estándar** y el **checklist**.

## El problema en una frase

El código trataba al **broker** como si fuera la cartera. Un broker no es una
cartera: IOL tiene dos cuentas (Argentina y EEUU) y Balanz tenía dos (la común y
la que era CERA). Cuando el broker y la cartera no coinciden, las posiciones se
mezclan o —peor— desaparecen sin dar error.

## Cómo estaba identificado (hallazgos)

| Dónde | Qué guardaba | Problema |
|---|---|---|
| `cartera.db` → tabla `brokers` | `iol_arg`, `balanz` | No existen `iol_eeuu` ni `balanz_cera` como entidades, aunque hay operaciones con ese valor. La tabla describe proveedores, no carteras. |
| `cartera.db` → `operaciones.broker` | `iol_arg`, `balanz` | Es el proveedor del que salió el boleto. |
| `cartera.db` → `operaciones.cuenta` | `iol_arg`, `iol_eeuu`, `balanz`, `balanz_cera`, **NULL** | Columna agregada después, sin FK, sin validación y **nullable**: 8 operaciones viejas quedaron en NULL. |
| `serve.py` → `build_posiciones()` | `op.get("cuenta") or "iol_arg"` | **Asumía que toda operación sin cuenta es de IOL Argentina.** Suposición válida solo para una cartera. |
| `serve.py` → `/api/posiciones` | `?broker=iol_eeuu` | Devolvía **cero filas sin error**. La cuenta EEUU quedaba invisible. |
| `visor/server.js` | lista `CUENTAS` hardcodeada | El desplegable y la valuación solo conocían las cuatro carteras de este repo. Cualquier usuario con otras cuentas veía la mitad. |
| `visor` → formulario de operaciones | ticker, fecha, tipo, cantidad, precio | **No tenía campo de cartera**: toda operación manual caía en “la principal”. |
| `visor` → `data/ops.json` | `cuenta: o.cuenta \|\| null` | Arrastraba los NULL de la base. |

### Los dos errores que esto produjo (evidencia)

1. **IOL EEUU desaparecida.** El visor pedía `/api/posiciones?broker=iol_eeuu`;
   el servicio no conoce ese broker y contesta `200` con `posiciones: []`.
   Eran **9 papeles y US$ 3.568** fuera de todos los totales, sin ningún error a
   la vista.
2. **Operaciones huérfanas.** Las 8 filas con `cuenta = NULL` solo se podían
   atribuir “porque sí” a `iol_arg`. Si mañana hubiera una cuenta nueva, esas
   operaciones se habrían ido a la cartera equivocada sin avisar.

## Estándar (desde 2026-12-31)

**La unidad de cartera es la cuenta, no el broker.**

```
cuenta_id  =  <broker>_<sufijo>      ej: iol_arg, iol_eeuu, balanz_cera
broker     =  proveedor del que sale el export     ej: iol_arg, balanz
```

Reglas:

1. **Toda operación tiene cuenta.** Si falta, pertenece a la **cuenta principal
   de su broker** (`cuentas.principal = 1`), nunca a una cuenta fija escrita en
   el código.
2. **Un broker puede tener N cuentas**, exactamente una principal.
3. **Se filtra siempre por `cuenta`**, nunca solo por `broker`. La llamada
   canónica es `GET /api/posiciones?broker=<broker>&cuenta=<cuenta_id>`.
4. **Nadie hardcodea carteras.** El visor las pregunta por `GET /api/cuentas`;

```json
{"cuentas": [
  {"id": "iol_arg",     "broker": "iol_arg", "nombre": "IOL Argentina", "principal": 1, "operaciones": 359},
  {"id": "iol_eeuu",    "broker": "iol_arg", "nombre": "IOL EEUU",      "principal": 0, "operaciones": 14},
  {"id": "balanz",      "broker": "balanz",  "nombre": "Balanz",        "principal": 1, "operaciones": 268},
  {"id": "balanz_cera", "broker": "balanz",  "nombre": "Balanz (ex CERA)", "principal": 0, "operaciones": 50}
]}
```

5. **El nombre es dato, no código.** Vive en la tabla `cuentas` y se puede
   editar sin tocar el programa.

### Modelo de datos

```sql
CREATE TABLE cuentas (
    id        TEXT PRIMARY KEY,   -- iol_arg, iol_eeuu, balanz_cera
    broker    TEXT NOT NULL,      -- iol_arg, balanz
    nombre    TEXT NOT NULL,      -- "IOL EEUU" (editable)
    moneda    TEXT DEFAULT 'ARS',
    principal INTEGER DEFAULT 0
);
```

`operaciones.cuenta` sigue existiendo y ahora se interpreta con esta tabla. La
tabla se **siembra sola** la primera vez, leyendo las operaciones ya cargadas:
un id por broker (principal) y uno por cada valor distinto de `cuenta`.

## Si clonás el repo para tus cuentas

1. Cargá las operaciones con su `cuenta`. Si usás un solo broker y una sola
   cuenta, poné el mismo id en `broker` y en `cuenta` (o dejá `cuenta` vacío: va
   a la principal).
2. Abrí `GET /api/cuentas` del servicio de cartera y verificá que aparezcan
   **todas** tus carteras, con operaciones > 0.
3. Abrí el visor y mirá el desplegable de **Mi cartera**: tiene que listar la
   misma cantidad. Si falta una, es que tiene 0 posiciones o que el filtro está
   mal — no que “no hay datos”.
4. Sumá los totales por cartera y compará con el total general. Tienen que
   cerrar (diferencia < 1% por precios).

### Checklist de verificación

```bash
# 1. ¿el servicio conoce todas las cuentas?
curl -s localhost:9000/api/cuentas | jq '.cuentas[] | [.id, .operaciones]'

# 2. ¿cada cuenta devuelve posiciones?
for c in iol_arg iol_eeuu balanz balanz_cera; do
  b=$(curl -s localhost:9000/api/cuentas | jq -r ".cuentas[] | select(.id==\"$c\") | .broker")
  echo -n "$c: "
  curl -s "localhost:9000/api/posiciones?broker=$b&cuenta=$c" | jq '.posiciones | length'
done

# 3. ¿el visor ve lo mismo?
curl -s localhost:8791/api/cuentas | jq '.cuentas[] | [.id, .nombre]'
```

## La columna `operaciones.cuenta` en detalle

```sql
broker TEXT NOT NULL,          -- proveedor: iol_arg, balanz
cuenta TEXT,                   -- cartera: iol_arg, iol_eeuu, balanz, balanz_cera
                               -- nullable, sin default, sin FK, sin CHECK
```

`broker` es obligatorio; `cuenta` no. Por eso **cualquier camino que inserte una
operación sin acordarse de la cuenta la deja en NULL** — pasó con las 8
aperturas de posición (compras sin monto, `total_ars = 0`, anteriores a oct-2023).

Al leer, `serve.py` resuelve el hueco con `COALESCE(cuenta, principal(broker))`.
Eso funciona, pero es una **suposición**: si el día de mañana ese broker tiene
dos carteras y una operación huérfana, se va a la principal sin avisar.

### Blindaje (desde 2026-12-31)

1. Las filas huérfanas se completaron: **0 NULL** en la base.
2. Un trigger completa cualquier inserción futura, venga de donde venga:

```sql
CREATE TRIGGER operaciones_cuenta_default
AFTER INSERT ON operaciones
FOR EACH ROW WHEN NEW.cuenta IS NULL OR NEW.cuenta = ''
BEGIN
  UPDATE operaciones SET cuenta = COALESCE(
      (SELECT id FROM cuentas WHERE broker = NEW.broker ORDER BY principal DESC LIMIT 1),
      NEW.broker)
  WHERE id = NEW.id;
END;
```

Así un script nuevo, un backfill o un INSERT a mano no pueden volver a dejar
operaciones sin cartera.

### La clave foránea, ahora de verdad

Al principio la relación se emulaba con un trigger. El 2026-12-31 la tabla se
rehízo para que la base misma la garantice:

```sql
CREATE TABLE operaciones (
    ...
    cuenta TEXT NOT NULL REFERENCES cuentas(id) ON UPDATE CASCADE,
    UNIQUE (transaccion_nro, broker)
);
```

Dos cambios chicos pero decisivos:

1. **`NOT NULL`**: no existe una operación sin cartera. Punto.
2. **`REFERENCES cuentas(id)`**: solo acepta una cartera que exista.

Y uno que no se ve en el esquema pero es el que hace que la FK sirva:

```python
self.conn = sqlite3.connect(path)
self.conn.execute("PRAGMA foreign_keys = ON")
```

**SQLite no hace cumplir las claves foráneas por defecto**, y la opción es por
conexión, no por base. Sin esa línea la FK sería decorativa: ahí es donde mucha
gente cree que tiene integridad y no la tiene.

`operaciones` se rehizo en una transacción (crear nueva, copiar 691 filas,
renombrar) con el servicio parado. Verificado después: 691 filas, `integrity_check`
ok, `foreign_key_check` vacío y las posiciones por cartera idénticas
(42 / 9 / 8 / 0).

Comportamiento con la FK puesta:

| Intento | Resultado |
|---|---|
| broker con cartera, sin `cuenta` | entra en la **principal** de ese broker |
| cartera válida | entra |
| cartera de otro broker | **aborta**: `la cartera iol_eeuu no pertenece al broker balanz` |
| cartera inexistente (`IOL_ARG`) | **aborta**: `la cartera 'IOL_ARG' no existe` |
| broker nuevo, sin cartera | entra y **registra** la cartera principal del broker |

La resolución vive en `DB.resolver_cuenta(broker, cuenta)`, y todo lo que
inserta pasa por ahí (`insert_operacion`, `sync_db`, `cerrar_db`,
`persist_eventos`). Antes `sync_db` escribía `cuenta = 'iol_arg'` **fijo**: una
operación de Balanz entraba a la cartera de IOL.

Queda además un trigger que da un mensaje legible cuando la cartera existe pero
es de otro broker — la FK sola diría `FOREIGN KEY constraint failed`, que no
ayuda a nadie.

### Formulario

El desplegable del cargador de operaciones lista **solo** lo que existe en
`cuentas`, agrupado por broker, con la principal marcada:

```
Balanz
  Balanz · principal
  Balanz (ex CERA)
IOL
  IOL Argentina · principal
  IOL EEUU
```

No hay un desplegable de broker aparte a propósito: permitiría combinaciones
imposibles (Balanz + IOL EEUU). El broker se deduce de la cartera y se muestra
debajo en gris (`broker: iol_arg · moneda: ARS`).

### Crear una cartera desde el panel

El desplegable termina en **"+ Nueva cartera…"**. Al elegirla se despliega un
mini formulario: broker (los existentes o uno nuevo), nombre y moneda. Se crea
con `POST /api/cuentas`, que el visor hace de proxy al servicio de cartera; el
id se deriva del nombre (`IOL EEUU` → `iol_eeuu`) y la primera cartera de un
broker nace como principal.

Con esto un usuario que clona el repo puede arrancar de cero: no hay ninguna
cartera predefinida ni hace falta tocar SQL.

## Deuda pendiente

- El `ON UPDATE CASCADE` cubre el cambio de id de una cartera, pero **no hay
  `ON DELETE`**: borrar una cartera con operaciones falla, que es lo que
  queremos (mejor que borrar historial en silencio).
- `operaciones_historico` (tabla vieja, de la migración) sigue sin FK. Es un
  archivo histórico, no se lee para calcular.
- El `brokers` de la base sigue teniendo una fila por proveedor; ya no se usa
  para agrupar carteras, pero quedó por compatibilidad.
- El resumen gráfico (valor/rendimiento) y la tabla de posiciones tienen
  selectores separados. Mismo criterio, distinto estado en pantalla.
