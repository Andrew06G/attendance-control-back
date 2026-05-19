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

let ultimoUidEscaneado = null;
let ultimoUidEscaneadoAt = null;
let modoRfid = 'asistencia';
let modoActivadoAt = null;
let columnasUsuarios = { id: false, documento: false };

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
  db.query('ALTER TABLE usuarios ADD COLUMN documento VARCHAR(30) NULL', (err) => {
    if (err && err.code !== 'ER_DUP_FIELDNAME') {
      console.warn('Aviso migracion documento:', err.message);
    }
    cargarColumnasUsuarios();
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
  });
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
}

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'RFID backend activo' });
});

app.get('/asistencias', (_req, res) => {
  const query = `
    SELECT
      a.id,
      a.id_rfid,
      u.nombre,
      a.fecha,
      a.hora
    FROM asistencias a
    INNER JOIN usuarios u ON u.id_rfid = a.id_rfid
    ORDER BY a.fecha DESC, a.hora DESC, a.id DESC
  `;

  db.query(query, (err, rows) => {
    if (err) {
      console.error('Error /asistencias:', err);
      return res.status(500).json({ message: 'Error al obtener asistencias' });
    }
    return res.json(rows);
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

  if (!columnasUsuarios.documento) {
    return res.status(500).json({
      message: 'La columna documento no existe. Ejecute: ALTER TABLE usuarios ADD COLUMN documento VARCHAR(30) NULL;'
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

  db.query('DELETE FROM usuarios WHERE id_rfid = ?', [uid], (err, result) => {
    if (err) {
      console.error('Error /usuarios DELETE:', err);
      return res.status(500).json({ message: 'Error al eliminar usuario' });
    }
    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Usuario no encontrado' });
    }
    return res.status(204).send();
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

function upsertUsuario(uid, name, doc, res) {
  db.query('SELECT id_rfid FROM usuarios WHERE id_rfid = ?', [uid], (findErr, rows) => {
    if (findErr) {
      console.error('Error buscando usuario por UID:', findErr);
      return res.status(500).json({ message: 'Error al validar usuario existente' });
    }

    if (rows.length > 0) {
      db.query(
        'UPDATE usuarios SET nombre = ?, documento = ? WHERE id_rfid = ?',
        [name, doc, uid],
        (updateErr) => {
          if (updateErr) {
            console.error('Error actualizando usuario:', updateErr);
            return res.status(500).json({ message: 'Error al actualizar usuario' });
          }
          return res.status(200).json({ id_rfid: uid, nombre: name, documento: doc });
        }
      );
      return;
    }

    db.query(
      'INSERT INTO usuarios (id_rfid, nombre, documento) VALUES (?, ?, ?)',
      [uid, name, doc],
      (insertErr) => {
        if (insertErr) {
          if (insertErr.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({ message: 'Ese UID o documento ya esta registrado' });
          }
          console.error('Error creando usuario:', insertErr);
          return res.status(500).json({ message: 'Error al crear usuario' });
        }
        return res.status(201).json({ id_rfid: uid, nombre: name, documento: doc });
      }
    );
  });
}

const port = new SerialPort({
  path: SERIAL_PORT,
  baudRate: SERIAL_BAUD_RATE
});

const parser = port.pipe(new ReadlineParser({ delimiter: '\r\n' }));
let ultimoUID = null;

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
  }, 3000);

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

      db.query(
        'INSERT INTO asistencias (id_rfid, fecha, hora) VALUES (?, ?, ?)',
        [uid, fecha, hora],
        (insertErr) => {
          if (insertErr) {
            console.error(insertErr);
          } else {
            console.log(`Asistencia registrada para ${usuario.nombre}`);
          }
        }
      );
    } else {
      console.log('Usuario NO registrado');
    }
  });
});

activarModo('asistencia');

app.listen(API_PORT, () => {
  console.log(`API HTTP escuchando en http://localhost:${API_PORT}`);
});
