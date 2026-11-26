-- Google Calendar (B1, 24/11/2026): el calendario de cada entrevistadora y el resultado de la última
-- comprobación («Probar conexión», Configuración › Agenda › Entrevistadoras).

CREATE TYPE "public"."acceso_calendario" AS ENUM('ESCRITURA', 'LECTURA', 'SOLO_OCUPADO', 'SIN_ACCESO', 'ERROR');--> statement-breakpoint
ALTER TABLE "entrevistadores" ADD COLUMN "calendario_id" text;--> statement-breakpoint
ALTER TABLE "entrevistadores" ADD COLUMN "calendario_acceso" "acceso_calendario";--> statement-breakpoint
ALTER TABLE "entrevistadores" ADD COLUMN "calendario_comprobado_en" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "entrevistadores" ADD COLUMN "calendario_error" text;