-- =============================================================================
-- Base de datos RFID / asistencias (sin ORM; importar con mysql < init_database.sql)
-- =============================================================================

CREATE DATABASE IF NOT EXISTS asistencia
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE asistencia;

-- Usuarios matriculados con la tarjeta (UID hexadecimal del lector).
CREATE TABLE IF NOT EXISTS usuarios (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  id_rfid VARCHAR(64) NOT NULL,
  nombre VARCHAR(255) NOT NULL,
  documento VARCHAR(12) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_usuarios_id_rfid (id_rfid),
  KEY idx_usuarios_documento (documento)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Historial de marcas de asistencia.
-- No hay FK hacia usuarios: al borrar un usuario las filas aquí se conservan.
-- nombre_registro = quien figuraba al marcar (historial fiel).
-- El backend rellena filas vacías al arrancar si el usuario aún existe, y antes de
-- borrar un usuario copia su nombre en las asistencias sin snapshot.
CREATE TABLE IF NOT EXISTS asistencias (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  id_rfid VARCHAR(64) NOT NULL,
  fecha DATE NOT NULL,
  hora TIME NOT NULL,
  nombre_registro VARCHAR(255) NULL,
  PRIMARY KEY (id),
  KEY idx_asistencias_id_rfid (id_rfid),
  KEY idx_asistencias_fecha (fecha),
  KEY idx_asistencias_fecha_hora (fecha, hora)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Datos de ejemplo (opcional): descomente si lo desea
-- INSERT INTO usuarios (id_rfid, nombre, documento) VALUES
--   ('A1B2C3D4', 'Usuario Demo', '12345678901');

-- Opcional (solo si ya tiene datos y aun NO ha reasignado UIDs):
-- Rellena nombre_registro con el nombre del usuario actual para filas antiguas.
-- No ejecute esto si ya reutilizo tarjetas: mezclaria nombres incorrectos.
-- UPDATE asistencias a
-- INNER JOIN usuarios u ON u.id_rfid = a.id_rfid
-- SET a.nombre_registro = u.nombre
-- WHERE (a.nombre_registro IS NULL OR TRIM(a.nombre_registro) = '');
