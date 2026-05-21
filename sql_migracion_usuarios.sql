USE asistencia;

-- Agregar documento si no existe (compatible con MySQL clasico)
ALTER TABLE usuarios ADD COLUMN documento VARCHAR(12) NULL;

-- Si ya existia como VARCHAR(30) u otro tamano, unificar a 12 caracteres maximo
ALTER TABLE usuarios MODIFY COLUMN documento VARCHAR(12) NULL;

-- Opcional: indice unico para evitar cedulas duplicadas
-- ALTER TABLE usuarios ADD UNIQUE KEY uk_documento (documento);

-- Nombre tal como estaba al marcar asistencia (historial fiel si se borra el usuario o se reasigna el UID)
ALTER TABLE asistencias ADD COLUMN nombre_registro VARCHAR(255) NULL;

-- Si al eliminar usuarios tambien desaparecen filas de asistencias, hay ON DELETE CASCADE.
-- Revise: SHOW CREATE TABLE asistencias;
-- Luego elimine la FK y cree una sin CASCADE, por ejemplo:
-- ALTER TABLE asistencias DROP FOREIGN KEY nombre_de_la_fk;
-- ALTER TABLE asistencias ADD CONSTRAINT fk_asistencias_usuario
--   FOREIGN KEY (id_rfid) REFERENCES usuarios(id_rfid) ON DELETE RESTRICT ON UPDATE CASCADE;
