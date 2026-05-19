USE asistencia;

-- Agregar documento si no existe (compatible con MySQL clasico)
ALTER TABLE usuarios ADD COLUMN documento VARCHAR(30) NULL;

-- Opcional: indice unico para evitar cedulas duplicadas
-- ALTER TABLE usuarios ADD UNIQUE KEY uk_documento (documento);
