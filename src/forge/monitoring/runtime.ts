import { forgeMonitoringSecrets } from '../../infrastructure/monitoring/kvs-secrets';
import { createMonitoringHandlers } from './handlers';
import {
  enrichMonitoringReceipt,
  processJsmAdmission,
} from '../incidents/runtime';
const handlers = createMonitoringHandlers(
  forgeMonitoringSecrets,
  enrichMonitoringReceipt,
  processJsmAdmission,
);
export const monitoringIngress = handlers.ingress;
export const monitoringRequest = handlers.request;
export const monitoringConsume = handlers.consume;
export const monitoringMigrate = handlers.migrate;
