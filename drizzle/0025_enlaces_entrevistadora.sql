-- Enlace de la entrevistadora (27/11/2026): 10 minutos antes de la cita, un correo con un enlace
-- sin login para rellenar la ficha y registrar el resultado o «No se presentó».

CREATE TABLE "enlaces_entrevistadora" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entrevista_id" uuid NOT NULL,
	"entrevistador_id" uuid NOT NULL,
	"inicio_avisado" timestamp with time zone NOT NULL,
	"token_hash" text NOT NULL,
	"expira_en" timestamp with time zone NOT NULL,
	"ultimo_uso_en" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enlaces_entrevistadora_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "enlaces_entrevistadora_aviso_uq" UNIQUE("entrevista_id","entrevistador_id","inicio_avisado")
);
--> statement-breakpoint
ALTER TABLE "enlaces_entrevistadora" ADD CONSTRAINT "enlaces_entrevistadora_entrevista_id_entrevistas_id_fk" FOREIGN KEY ("entrevista_id") REFERENCES "public"."entrevistas"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enlaces_entrevistadora" ADD CONSTRAINT "enlaces_entrevistadora_entrevistador_id_entrevistadores_id_fk" FOREIGN KEY ("entrevistador_id") REFERENCES "public"."entrevistadores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "enlaces_entrevistadora_entrevista_idx" ON "enlaces_entrevistadora" USING btree ("entrevista_id");