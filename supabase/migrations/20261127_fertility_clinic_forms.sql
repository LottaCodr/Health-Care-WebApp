-- Fertility Clinic structured clinical forms (Infertility History, Long & Short Protocol,
-- IVF Laboratory Form, and Post-Embryo Transfer Medication & Monitoring Form).

CREATE TABLE IF NOT EXISTS public.fertility_clinic_forms (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
    cycle_id uuid NULL REFERENCES public.ivf_cycles(id) ON DELETE SET NULL,
    form_type text NOT NULL CHECK (
        form_type IN (
            'infertility_history',
            'protocol_calendar',
            'ivf_lab',
            'post_embryo_transfer'
        )
    ),
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'completed', 'signed')),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_by uuid NULL REFERENCES public.staffs(id) ON DELETE SET NULL,
    updated_by uuid NULL REFERENCES public.staffs(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fertility_forms_patient_type
    ON public.fertility_clinic_forms (patient_id, form_type, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_fertility_forms_cycle_type
    ON public.fertility_clinic_forms (cycle_id, form_type)
    WHERE cycle_id IS NOT NULL;

ALTER TABLE public.fertility_clinic_forms ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "fertility_clinic_forms select staff" ON public.fertility_clinic_forms;
CREATE POLICY "fertility_clinic_forms select staff"
    ON public.fertility_clinic_forms
    FOR SELECT
    TO authenticated
    USING ((SELECT public.is_staff()));

DROP POLICY IF EXISTS "fertility_clinic_forms insert staff" ON public.fertility_clinic_forms;
CREATE POLICY "fertility_clinic_forms insert staff"
    ON public.fertility_clinic_forms
    FOR INSERT
    TO authenticated
    WITH CHECK ((SELECT public.is_staff()));

DROP POLICY IF EXISTS "fertility_clinic_forms update staff" ON public.fertility_clinic_forms;
CREATE POLICY "fertility_clinic_forms update staff"
    ON public.fertility_clinic_forms
    FOR UPDATE
    TO authenticated
    USING ((SELECT public.is_staff()))
    WITH CHECK ((SELECT public.is_staff()));

DROP POLICY IF EXISTS "fertility_clinic_forms delete admin" ON public.fertility_clinic_forms;
CREATE POLICY "fertility_clinic_forms delete admin"
    ON public.fertility_clinic_forms
    FOR DELETE
    TO authenticated
    USING ((SELECT public.staff_has_role('Admin'::text)));
