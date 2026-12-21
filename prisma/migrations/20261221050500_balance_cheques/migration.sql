-- Se conserva la referencia histórica aun si el abono se anula posteriormente.
BEGIN;
ALTER TABLE "balance_clasificaciones" ADD COLUMN "abono_id" TEXT;
CREATE UNIQUE INDEX "balance_clasificaciones_abono_id_key" ON "balance_clasificaciones"("abono_id");
COMMIT;
