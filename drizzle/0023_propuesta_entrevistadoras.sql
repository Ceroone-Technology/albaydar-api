-- Google Calendar (B1, 24/11/2026): quién hace la entrevista de cada propuesta de citación.

CREATE TABLE "propuesta_entrevistadores" (
	"propuesta_id" uuid NOT NULL,
	"entrevistador_id" uuid NOT NULL,
	CONSTRAINT "propuesta_entrevistadores_propuesta_id_entrevistador_id_pk" PRIMARY KEY("propuesta_id","entrevistador_id")
);
--> statement-breakpoint
ALTER TABLE "propuesta_entrevistadores" ADD CONSTRAINT "propuesta_entrevistadores_propuesta_id_propuestas_cita_id_fk" FOREIGN KEY ("propuesta_id") REFERENCES "public"."propuestas_cita"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "propuesta_entrevistadores" ADD CONSTRAINT "propuesta_entrevistadores_entrevistador_id_entrevistadores_id_fk" FOREIGN KEY ("entrevistador_id") REFERENCES "public"."entrevistadores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "propuesta_entrevistadores_entrevistador_idx" ON "propuesta_entrevistadores" USING btree ("entrevistador_id");