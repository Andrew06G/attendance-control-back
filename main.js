require('dotenv').config();

const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const mysql = require('mysql2');
const express = require('express');

const API_PORT = Number(process.env.API_PORT) || 3000;
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || 'http://localhost:4200';
const SERIAL_PORT = process.env.SERIAL_PORT || '/dev/ttyACM0';
const SERIAL_BAUD_RATE = Number(process.env.SERIAL_BAUD_RATE) || 9600;
const app = express();

/** UID leido del lector (hex). Rechaza texto arbitrario en la API. */
const UID_HEX_API = /^[A-Fa-f0-9]{4,64}$/;
/** Documento solo digitos (cédula / identificación numérica), 5 a 12 digitos. */
const DOCUMENTO_SOLO_DIGITOS = /^\d{5,12}$/;

/** Evita doble registro de asistencia por rebotes del lector (ms). */
const DEBOUNCE_LECTURA_MS = 1350;

let ultimoUidEscaneado = null;
let ultimoUidEscaneadoAt = null;
let modoRfid = 'asistencia';
let modoActivadoAt = null;
let columnasUsuarios = { id: false, documento: false };
let columnasAsistencias = { nombreRegistro: false };
/** Ultimo resultado de intento de asistencia (para toasts en el dashboard). */
let ultimoEventoAsistencia = null;

app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', FRONTEND_ORIGIN);
  res.header('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});

if (!process.env.DB_USER || !process.env.DB_PASSWORD) {
  console.error(
    'Faltan DB_USER o DB_PASSWORD. Copie .env.example a .env y configure sus credenciales.'
  );
  process.exit(1);
}

const db = mysql.createConnection({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'asistencia'
});

db.connect(err => {
  if (err) {
    console.error('Error DB:', err);
    return;
  }
  console.log('Conectado a MySQL');
  asegurarEsquemaUsuarios();
});

function asegurarEsquemaUsuarios() {
  db.query('ALTER TABLE usuarios ADD COLUMN documento VARCHAR(12) NULL', (err) => {
    if (err && err.code !== 'ER_DUP_FIELDNAME') {
      console.warn('Aviso migracion documento:', err.message);
    }
    db.query('ALTER TABLE usuarios MODIFY COLUMN documento VARCHAR(12) NULL', (errM) => {
      if (errM && errM.code !== 'ER_BAD_FIELD_ERROR') {
        console.warn('Aviso MODIFY documento:', errM.message);
      }
      db.query(
        'ALTER TABLE asistencias ADD COLUMN nombre_registro VARCHAR(255) NULL',
        (err2) => {
          if (err2 && err2.code !== 'ER_DUP_FIELDNAME') {
            console.warn('Aviso migracion nombre_registro asistencias:', err2.message);
          }
          cargarColumnasUsuarios();
        }
      );
    });
  });
}

function cargarColumnasUsuarios() {
  db.query('SHOW COLUMNS FROM usuarios', (err, cols) => {
    if (err) {
      console.error('No se pudieron leer columnas de usuarios:', err.message);
      return;
    }
    const names = cols.map((c) => c.Field);
    columnasUsuarios = {
      id: names.includes('id'),
      documento: names.includes('documento')
    };
    console.log('Columnas usuarios detectadas:', columnasUsuarios);
    cargarColumnasAsistencias();
  });
}

function cargarColumnasAsistencias() {
  db.query('SHOW COLUMNS FROM asistencias', (err, cols) => {
    if (err) {
      console.error('No se pudieron leer columnas de asistencias:', err.message);
      return;
    }
    const names = cols.map((c) => c.Field);
    columnasAsistencias = {
      nombreRegistro: names.includes('nombre_registro')
    };
    console.log('Columnas asistencias detectadas:', columnasAsistencias);
    backfillNombreRegistroVacios();
  });
}

function expresionNombreAsistenciaSql() {
  if (columnasAsistencias.nombreRegistro) {
    return `CASE WHEN TRIM(COALESCE(a.nombre_registro, '')) <> '' THEN TRIM(a.nombre_registro) ELSE '(sin nombre archivado)' END`;
  }
  return `COALESCE(u.nombre, '(sin usuario registrado)')`;
}

function backfillNombreRegistroVacios() {
  if (!columnasAsistencias.nombreRegistro) {
    return;
  }
  db.query(
    `UPDATE asistencias a
     INNER JOIN usuarios u ON u.id_rfid = a.id_rfid
     SET a.nombre_registro = u.nombre
     WHERE (a.nombre_registro IS NULL OR TRIM(a.nombre_registro) = '')`,
    (err, result) => {
      if (err) {
        console.warn('Backfill nombre_registro:', err.message);
        return;
      }
      if (result.affectedRows > 0) {
        console.log(
          `Backfill nombre_registro: ${result.affectedRows} filas (usuario aun matriculado con ese UID).`
        );
      }
    }
  );
}

function congelarNombresAsistenciasAntesDeBorrarUsuario(uid, callback) {
  if (!columnasAsistencias.nombreRegistro) {
    return callback(null);
  }
  db.query(
    `UPDATE asistencias a
     INNER JOIN usuarios u ON u.id_rfid = a.id_rfid
     SET a.nombre_registro = u.nombre
     WHERE a.id_rfid = ?
       AND (a.nombre_registro IS NULL OR TRIM(a.nombre_registro) = '')`,
    [uid],
    callback
  );
}

function camposSelectUsuarios() {
  const campos = ['id_rfid', 'nombre'];
  if (columnasUsuarios.id) campos.unshift('id');
  if (columnasUsuarios.documento) campos.push('documento');
  return campos.join(', ');
}

function limpiarCapturaUid() {
  ultimoUidEscaneado = null;
  ultimoUidEscaneadoAt = null;
}

function activarModo(modo) {
  modoRfid = modo;
  modoActivadoAt = new Date().toISOString();
  limpiarCapturaUid();
  if (modo !== 'asistencia') {
    ultimoEventoAsistencia = null;
  }
}

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'RFID backend activo' });
});

app.get('/asistencias', (req, res) => {
  const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
  let pageSize = parseInt(String(req.query.pageSize ?? '20'), 10) || 20;
  pageSize = Math.min(100, Math.max(1, pageSize));

  const nombreFiltro = (req.query.nombre ?? '').toString().trim();
  const fechaFiltro = (req.query.fecha ?? '').toString().trim().slice(0, 10);

  const nombreExpr = expresionNombreAsistenciaSql();
  const paramsWhere = [];
  let whereSql = 'WHERE 1=1';
  if (nombreFiltro) {
    whereSql += ` AND (${nombreExpr}) LIKE ?`;
    paramsWhere.push(`%${nombreFiltro}%`);
  }
  if (fechaFiltro) {
    whereSql += ' AND a.fecha = ?';
    paramsWhere.push(fechaFiltro);
  }

  const fromSql = `
    FROM asistencias a
    LEFT JOIN usuarios u ON u.id_rfid = a.id_rfid
    ${whereSql}
  `;

  const countSql = `SELECT COUNT(*) AS total ${fromSql}`;
  const listSql = `
    SELECT a.id, a.id_rfid, ${nombreExpr} AS nombre, a.fecha, a.hora
    ${fromSql}
    ORDER BY a.fecha DESC, a.hora DESC, a.id DESC
    LIMIT ? OFFSET ?
  `;

  db.query(countSql, paramsWhere, (err, countRows) => {
    if (err) {
      console.error('Error /asistencias (conteo):', err);
      return res.status(500).json({ message: 'Error al obtener asistencias' });
    }
    const total = Number(countRows[0]?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const pageClamped = Math.min(page, totalPages);
    const offset = (pageClamped - 1) * pageSize;
    db.query(listSql, [...paramsWhere, pageSize, offset], (err2, rows) => {
      if (err2) {
        console.error('Error /asistencias:', err2);
        return res.status(500).json({ message: 'Error al obtener asistencias' });
      }
      return res.json({
        items: rows,
        total,
        page: pageClamped,
        pageSize,
        totalPages
      });
    });
  });
});

app.get('/asistencias/dashboard-resumen', (_req, res) => {
  const hoy = new Date().toISOString().split('T')[0];
  const nombreExpr = expresionNombreAsistenciaSql();
  db.query('SELECT COUNT(*) AS c FROM asistencias WHERE fecha = ?', [hoy], (e1, r1) => {
    if (e1) {
      console.error('Error /asistencias/dashboard-resumen (conteo):', e1);
      return res.status(500).json({ message: 'Error al leer metricas' });
    }
    const totalHoy = Number(r1[0]?.c ?? 0);
    const sqlUltimas = `
      SELECT a.id, a.id_rfid, ${nombreExpr} AS nombre, a.fecha, a.hora
      FROM asistencias a
      LEFT JOIN usuarios u ON u.id_rfid = a.id_rfid
      ORDER BY a.fecha DESC, a.hora DESC, a.id DESC
      LIMIT 15
    `;
    db.query(sqlUltimas, (e2, ultimas) => {
      if (e2) {
        console.error('Error /asistencias/dashboard-resumen:', e2);
        return res.status(500).json({ message: 'Error al leer ultimas asistencias' });
      }
      return res.json({ totalHoy, ultimas });
    });
  });
});

app.get('/usuarios', (_req, res) => {
  const sql = `SELECT ${camposSelectUsuarios()} FROM usuarios ORDER BY nombre ASC`;
  db.query(sql, (err, rows) => {
    if (err) {
      console.error('Error /usuarios GET:', err);
      return res.status(500).json({ message: 'Error al obtener usuarios' });
    }
    return res.json(rows);
  });
});

app.get('/usuarios/:id', (req, res) => {
  const uid = (req.params.id ?? '').trim();
  if (!uid) {
    return res.status(400).json({ message: 'UID invalido' });
  }

  const sql = `SELECT ${camposSelectUsuarios()} FROM usuarios WHERE id_rfid = ?`;
  db.query(sql, [uid], (err, rows) => {
    if (err) {
      console.error('Error /usuarios/:id GET:', err);
      return res.status(500).json({ message: 'Error al consultar usuario' });
    }
    if (rows.length === 0) {
      return res.status(404).json({ message: 'Usuario no encontrado' });
    }
    return res.json(rows[0]);
  });
});

app.post('/usuarios', (req, res) => {
  const { id_rfid, nombre, documento } = req.body ?? {};
  const uid = (id_rfid ?? '').toString().trim();
  const name = (nombre ?? '').toString().trim();
  const doc = (documento ?? '').toString().trim();

  if (!uid || !name || !doc) {
    return res.status(400).json({ message: 'id_rfid, nombre y documento son obligatorios' });
  }

  if (!UID_HEX_API.test(uid)) {
    return res.status(400).json({
      message: 'UID invalido: debe ser hexadecimal del lector RFID (no se acepta texto manual arbitrario)'
    });
  }

  if (!DOCUMENTO_SOLO_DIGITOS.test(doc)) {
    return res.status(400).json({
      message: 'Documento invalido: solo numeros, entre 5 y 12 digitos'
    });
  }

  if (!columnasUsuarios.documento) {
    return res.status(500).json({
      message: 'La columna documento no existe. Ejecute: ALTER TABLE usuarios ADD COLUMN documento VARCHAR(12) NULL;'
    });
  }

  db.query(
    'SELECT id_rfid FROM usuarios WHERE documento = ? AND id_rfid <> ?',
    [doc, uid],
    (docErr, docRows) => {
      if (docErr) {
        console.error('Error validando documento:', docErr);
        return res.status(500).json({ message: 'Error validando documento' });
      }
      if (docRows.length > 0) {
        return res.status(409).json({ message: 'Ese documento ya pertenece a otro usuario' });
      }
      return upsertUsuario(uid, name, doc, res);
    }
  );
});

app.delete('/usuarios/:id', (req, res) => {
  const uid = (req.params.id ?? '').trim();
  if (!uid) {
    return res.status(400).json({ message: 'UID invalido' });
  }

  congelarNombresAsistenciasAntesDeBorrarUsuario(uid, (snapErr) => {
    if (snapErr) {
      console.error('Error congelando nombres en asistencias:', snapErr);
      return res.status(500).json({ message: 'Error al preservar nombres en el historial de asistencias' });
    }

    db.query('DELETE FROM usuarios WHERE id_rfid = ?', [uid], (err, result) => {
    if (err) {
      console.error('Error /usuarios DELETE:', err);
      if (err.errno === 1451 || err.code === 'ER_ROW_IS_REFERENCED_2') {
        return res.status(409).json({
          message:
            'MySQL impide borrar el usuario porque una clave foranea borra o bloquea asistencias. ' +
            'Elimine la FK en cascada o use ON DELETE RESTRICT: ver comentarios en sql_migracion_usuarios.sql'
        });
      }
      return res.status(500).json({ message: 'Error al eliminar usuario' });
    }
    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Usuario no encontrado' });
    }
    return res.status(204).send();
    });
  });
});

app.get('/rfid/ultimo-uid', (_req, res) => {
  const uidValido =
    ultimoUidEscaneado &&
    ultimoUidEscaneadoAt &&
    modoActivadoAt &&
    ultimoUidEscaneadoAt >= modoActivadoAt;

  res.json({
    uid: uidValido ? ultimoUidEscaneado : null,
    timestamp: uidValido ? ultimoUidEscaneadoAt : null,
    modo: modoRfid,
    modoDesde: modoActivadoAt
  });
});

app.get('/rfid/ultimo-evento-asistencia', (_req, res) => {
  if (!ultimoEventoAsistencia) {
    return res.json({ evento: null });
  }
  const ageMs = Date.now() - new Date(ultimoEventoAsistencia.at).getTime();
  if (Number.isNaN(ageMs) || ageMs > 45_000) {
    return res.json({ evento: null });
  }
  return res.json({ evento: ultimoEventoAsistencia });
});

app.post('/rfid/modo', (req, res) => {
  const { modo } = req.body ?? {};
  const modosValidos = ['asistencia', 'registro', 'eliminacion'];
  if (!modosValidos.includes(modo)) {
    return res.status(400).json({ message: 'Modo invalido. Use: asistencia, registro o eliminacion' });
  }
  activarModo(modo);
  console.log(`Modo RFID activo: ${modoRfid}`);
  return res.json({ modo: modoRfid, modoDesde: modoActivadoAt });
});

app.post('/rfid/limpiar-captura', (_req, res) => {
  limpiarCapturaUid();
  return res.json({ ok: true });
});

function registrarEventoAsistencia(payload) {
  ultimoEventoAsistencia = {
    at: new Date().toISOString(),
    uid: payload.uid,
    ok: payload.ok,
    nombre: payload.nombre,
    mensaje: payload.mensaje
  };
}

function upsertUsuario(uid, name, doc, res) {
  db.query(
    `INSERT INTO usuarios (id_rfid, nombre, documento) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE nombre = VALUES(nombre), documento = VALUES(documento)`,
    [uid, name, doc],
    (err, result) => {
      if (err) {
        if (err.code === 'ER_DUP_ENTRY') {
          return res.status(409).json({
            message:
              'Conflicto al guardar: el documento podria estar ya asignado a otro usuario, o hay un indice unico en la base de datos.'
          });
        }
        console.error('Error upsert usuario:', err);
        return res.status(500).json({ message: 'Error al guardar usuario' });
      }
      const insertado = result.affectedRows === 1;
      const statusCode = insertado ? 201 : 200;
      return res.status(statusCode).json({ id_rfid: uid, nombre: name, documento: doc });
    }
  );
}

let ultimoUID = null;

function insertarAsistencia(uid, fecha, hora, nombreRegistro) {
  if (columnasAsistencias.nombreRegistro) {
    db.query(
      'INSERT INTO asistencias (id_rfid, fecha, hora, nombre_registro) VALUES (?, ?, ?, ?)',
      [uid, fecha, hora, nombreRegistro],
      (insertErr) => {
        if (insertErr) {
          console.error(insertErr);
          registrarEventoAsistencia({
            ok: false,
            uid,
            mensaje: 'No se pudo guardar la asistencia en la base de datos.'
          });
        } else {
          registrarEventoAsistencia({ ok: true, uid, nombre: nombreRegistro });
          console.log(`Asistencia registrada para ${nombreRegistro}`);
        }
      }
    );
    return;
  }
  db.query(
    'INSERT INTO asistencias (id_rfid, fecha, hora) VALUES (?, ?, ?)',
    [uid, fecha, hora],
    (insertErr) => {
      if (insertErr) {
        console.error(insertErr);
        registrarEventoAsistencia({
          ok: false,
          uid,
          mensaje: 'No se pudo guardar la asistencia en la base de datos.'
        });
      } else {
        registrarEventoAsistencia({ ok: true, uid, nombre: nombreRegistro });
        console.log(`Asistencia registrada para ${nombreRegistro}`);
      }
    }
  );
}

function iniciarPuertoSerial() {
  const port = new SerialPort({
    path: SERIAL_PORT,
    baudRate: SERIAL_BAUD_RATE
  });

  port.on('error', (err) => {
    console.error(`Error puerto serial (${SERIAL_PORT}):`, err.message);
    console.error(
      'Cierra otras instancias de node main.js o el Monitor Serial del Arduino IDE.'
    );
  });

  port.on('open', () => {
    console.log(`Puerto serial conectado: ${SERIAL_PORT}`);
  });

  const parser = port.pipe(new ReadlineParser({ delimiter: '\r\n' }));

  parser.on('data', (data) => {
  console.log('Dato recibido:', data);

  if (!data.includes('UID:')) {
    return;
  }

  const match = data.match(/UID:([A-Fa-f0-9]+)/);
  if (!match) {
    return;
  }

  const uid = match[1].trim();
  ultimoUidEscaneado = uid;
  ultimoUidEscaneadoAt = new Date().toISOString();

  if (uid === ultimoUID) {
    return;
  }
  ultimoUID = uid;
  setTimeout(() => {
    ultimoUID = null;
  }, DEBOUNCE_LECTURA_MS);

  console.log('UID limpio:', uid);

  if (modoRfid === 'registro' || modoRfid === 'eliminacion') {
    console.log(`UID capturado (modo ${modoRfid}) - no se registra asistencia`);
    return;
  }

  db.query('SELECT * FROM usuarios WHERE id_rfid = ?', [uid], (err, results) => {
    if (err) {
      console.error(err);
      return;
    }

    if (results.length > 0) {
      const usuario = results[0];
      console.log('Usuario encontrado:', usuario.nombre);

      const now = new Date();
      const fecha = now.toISOString().split('T')[0];
      const hora = now.toTimeString().split(' ')[0];

      insertarAsistencia(uid, fecha, hora, usuario.nombre);
    } else {
      console.log('Usuario NO registrado');
      registrarEventoAsistencia({
        ok: false,
        uid,
        mensaje: 'Esa tarjeta no esta registrada en el sistema. No se registro asistencia.'
      });
    }
  });
  });
}

activarModo('asistencia');
iniciarPuertoSerial();

app.listen(API_PORT, () => {
  console.log(`API HTTP escuchando en http://localhost:${API_PORT}`);
});
