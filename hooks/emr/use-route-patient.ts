"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { labKeys, radiologyKeys, pharmacyKeys, patientKeys, consultationKeys } from "../query-keys";
import * as Routing from "@/lib/services/patient-routing.service";
import { unwrapResult } from "@/lib/utils/service-result";

/**
 * Doctor quick routing — send a patient to lab / radiology / pharmacy / front
 * desk / nurse, or handle medication, with or without a consultation.
 */
export function useRoutePatient() {
    const qc = useQueryClient();

    return useMutation({
        mutationFn: async (input: Routing.RoutePatientInput) =>
            unwrapResult(await Routing.routePatientWithoutConsultation(input)),

        onSuccess: (result) => {
            // Department queues + patient lists all change after routing.
            qc.invalidateQueries({ queryKey: labKeys.all() });
            qc.invalidateQueries({ queryKey: radiologyKeys.all() });
            qc.invalidateQueries({ queryKey: pharmacyKeys.prescriptions() });
            qc.invalidateQueries({ queryKey: pharmacyKeys.inventory() });
            qc.invalidateQueries({ queryKey: pharmacyKeys.dispensing(result.patientId) });
            qc.invalidateQueries({ queryKey: patientKeys.lists() });
            qc.invalidateQueries({ queryKey: patientKeys.detail(result.patientId) });
            qc.invalidateQueries({ queryKey: consultationKeys.byPatient(result.patientId) });
            qc.invalidateQueries({ queryKey: ["payments"] });
        },
    });
}
