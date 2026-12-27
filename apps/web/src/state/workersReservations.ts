import { WorkersReservationLedger } from "@t3tools/client-runtime/workers-placement";

/** This client's Workers reservations, keyed by stable draft command ID. */
export const workersReservationLedger = new WorkersReservationLedger();
