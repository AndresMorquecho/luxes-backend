-- No modificar roles, estados, abonos ni asientos existentes.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE nomina_registros IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE nomina_bases (
    nomina_id TEXT PRIMARY KEY REFERENCES nomina_registros(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    sueldo_diario DECIMAL(10,2) NOT NULL,
    tiene_contrato BOOLEAN NOT NULL,
    decimo_tercero_valor DECIMAL(10,2),
    decimo_cuarto_valor DECIMAL(10,2),
    iess_valor DECIMAL(10,2),
    capturada_en TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    migrada BOOLEAN NOT NULL DEFAULT false
);

-- Incluir todos los orígenes de rol, también QR, carga masiva y fondos de reserva.
CREATE FUNCTION capturar_base_nomina() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO nomina_bases (nomina_id, sueldo_diario, tiene_contrato, decimo_tercero_valor, decimo_cuarto_valor, iess_valor)
    SELECT NEW.id, sueldo_diario, tiene_contrato, decimo_tercero_valor, decimo_cuarto_valor, iess_valor
    FROM empleados WHERE id = NEW.empleado_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Falta la base salarial del rol'; END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER nomina_registros_capturar_base AFTER INSERT ON nomina_registros
FOR EACH ROW EXECUTE FUNCTION capturar_base_nomina();

-- Los roles antiguos solo tienen la base visible al migrar. Marcar su procedencia.
INSERT INTO nomina_bases (nomina_id, sueldo_diario, tiene_contrato, decimo_tercero_valor, decimo_cuarto_valor, iess_valor, migrada)
SELECT n.id, e.sueldo_diario, e.tiene_contrato, e.decimo_tercero_valor, e.decimo_cuarto_valor, e.iess_valor, true
FROM nomina_registros n LEFT JOIN empleados e ON e.id = n.empleado_id;
COMMIT;
