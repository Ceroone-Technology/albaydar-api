-- Google Calendar (B1, 24/11/2026): los eventos que la plataforma pone en el calendario de cada
-- entrevistadora y la cola de propuestas que hay que revisar (la llena un disparador).

CREATE TABLE "calendario_pendientes" (
	"propuesta_id" uuid PRIMARY KEY NOT NULL,
	"pedida_en" timestamp with time zone DEFAULT now() NOT NULL,
	"intentos" integer DEFAULT 0 NOT NULL,
	"proximo_intento" timestamp with time zone DEFAULT now() NOT NULL,
	"ultimo_error" text
);
--> statement-breakpoint
CREATE TABLE "eventos_calendario" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"propuesta_id" uuid NOT NULL,
	"franja_id" uuid NOT NULL,
	"entrevistador_id" uuid NOT NULL,
	"calendario_id" text NOT NULL,
	"google_evento_id" text NOT NULL,
	"firma" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eventos_calendario_franja_entrevistador_uq" UNIQUE("franja_id","entrevistador_id")
);
--> statement-breakpoint
ALTER TABLE "calendario_pendientes" ADD CONSTRAINT "calendario_pendientes_propuesta_id_propuestas_cita_id_fk" FOREIGN KEY ("propuesta_id") REFERENCES "public"."propuestas_cita"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eventos_calendario" ADD CONSTRAINT "eventos_calendario_propuesta_id_propuestas_cita_id_fk" FOREIGN KEY ("propuesta_id") REFERENCES "public"."propuestas_cita"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eventos_calendario" ADD CONSTRAINT "eventos_calendario_franja_id_franjas_agenda_id_fk" FOREIGN KEY ("franja_id") REFERENCES "public"."franjas_agenda"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eventos_calendario" ADD CONSTRAINT "eventos_calendario_entrevistador_id_entrevistadores_id_fk" FOREIGN KEY ("entrevistador_id") REFERENCES "public"."entrevistadores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "eventos_calendario_propuesta_idx" ON "eventos_calendario" USING btree ("propuesta_id");
--> statement-breakpoint
-- Cualquier cambio en las franjas de una propuesta (nueva, elegida, liberada, cancelada, caducada)
-- o en sus entrevistadoras la pone en la cola: así ningún camino del código se olvida de avisar.
CREATE FUNCTION "calendario_marcar_propuesta"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN p := OLD.propuesta_id; ELSE p := NEW.propuesta_id; END IF;
  -- Si la propuesta se está borrando (en cascada con la solicitud), no hay nada que revisar.
  IF p IS NOT NULL AND EXISTS (SELECT 1 FROM "propuestas_cita" WHERE "id" = p) THEN
    INSERT INTO "calendario_pendientes" ("propuesta_id") VALUES (p)
    ON CONFLICT ("propuesta_id") DO UPDATE SET "pedida_en" = now(), "intentos" = 0, "proximo_intento" = now(), "ultimo_error" = NULL;
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "franjas_agenda_calendario" AFTER INSERT OR UPDATE OF "estado", "inicio", "fin" ON "franjas_agenda"
  FOR EACH ROW EXECUTE FUNCTION "calendario_marcar_propuesta"();--> statement-breakpoint
CREATE TRIGGER "propuesta_entrevistadores_calendario" AFTER INSERT OR DELETE ON "propuesta_entrevistadores"
  FOR EACH ROW EXECUTE FUNCTION "calendario_marcar_propuesta"();
