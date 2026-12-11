// Every depotflow service for one data folder, sharing one store and one clock.
import { createJsonStore } from './store/jsonStore.js';
import { createCatalogService } from './services/catalogService.js';
import { createInboundService } from './services/inboundService.js';
import { createAllocationService } from './services/allocationService.js';
import { createOrderService } from './services/orderService.js';
import { createTransferService } from './services/transferService.js';
import { createReturnService } from './services/returnService.js';
import { createStocktakeService } from './services/stocktakeService.js';
import { createFulfillmentWorkflow } from './workflows/fulfillmentWorkflow.js';
import { createAnalyticsWorkflow } from './workflows/analyticsWorkflow.js';
import { createMigrationAndAudit } from './ops/migrationAndAudit.js';

export function createDepotApp({ dataDir, now = () => new Date() }) {
  const store = createJsonStore(dataDir);
  const catalog = createCatalogService(store, { now });
  const allocation = createAllocationService(store, { now });
  const orders = createOrderService(store, { now });
  const transfers = createTransferService(store, { now });
  return {
    store,
    catalog,
    inbound: createInboundService(store, { now }),
    allocation,
    orders,
    transfers,
    returns: createReturnService(store, { now }),
    stocktake: createStocktakeService(store, { now }),
    fulfillment: createFulfillmentWorkflow({ store, catalogService: catalog, allocationService: allocation, orderService: orders, now }),
    analytics: createAnalyticsWorkflow({
      store, catalogService: catalog, allocationService: allocation, orderService: orders, transferService: transfers, now,
    }),
    ops: createMigrationAndAudit({ store, now }),
  };
}
