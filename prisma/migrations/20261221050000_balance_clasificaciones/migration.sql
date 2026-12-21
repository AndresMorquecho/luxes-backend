-- Tabla independiente para conservar los asientos originales y los cierres históricos.
BEGIN;
CREATE TABLE "balance_clasificaciones" (
    "origen" TEXT NOT NULL CHECK ("origen" IN ('ingreso','gasto')),
    "movimiento_id" TEXT NOT NULL,
    "version" TIMESTAMP(3) NOT NULL,
    "fecha" DATE NOT NULL,
    "monto" DECIMAL(12,2) NOT NULL,
    "original" TEXT NOT NULL,
    "categoria" TEXT NOT NULL,
    "motivo" TEXT NOT NULL,
    "creado_en" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "balance_clasificaciones_pkey" PRIMARY KEY ("origen","movimiento_id","version")
);
CREATE INDEX "balance_clasificaciones_fecha_idx" ON "balance_clasificaciones"("fecha");
COMMIT;
