-- ═══════════════════════════════════════════════════════════════════════════════
-- Allow doctors to create pending nursing handoffs
--
-- ISSUE
--   The consultation form authorizes a Doctor to request post-consultation
--   nursing care, but the `nursing_actions` INSERT policy only allowed Nurses.
--   The app guard therefore passed and the database rejected the insert with
--   SQLSTATE 42501, leaving the saved consultation in the Doctor queue.
--
-- FIX
--   Keep Nurse/Admin inserts unchanged and allow active Doctors to INSERT only
--   Pending actions. Nurse-only UPDATE/DELETE policies are intentionally not
--   changed; completing nursing work remains a nursing responsibility.
--
-- Idempotent — safe to apply more than once. Does not redefine role matchers.
-- ═══════════════════════════════════════════════════════════════════════════════

drop policy if exists "nursing_actions write nurse" on public.nursing_actions;
create policy "nursing_actions write nurse" on public.nursing_actions
  for insert to authenticated
  with check (
    public.staff_can('Nurse')
    or (
      public.staff_can('Doctor')
      and status = 'Pending'
    )
  );
