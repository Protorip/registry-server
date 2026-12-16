import type { createUpstream } from "../upstream.js";
import type { ConnectRouter } from "@connectrpc/connect";
import { moduleVisibility } from "../services/refs.js";
import { ModuleState } from "../gen/buf/registry/module/v1/module_pb.js";
import { ModuleService } from "../gen/buf/registry/module/v1/module_service_pb.js";
import type { createModules } from "../services/modules.js";
import { moduleMessage } from "../wire.js";
import { mapOrder, parseRef, type GetAuthorize } from "./inputs.js";

export function registerModules(
  router: ConnectRouter,
  modules: ReturnType<typeof createModules>,
  getAuthorize: GetAuthorize,
  upstream: ReturnType<typeof createUpstream>,
) {
  router.service(ModuleService, {
    async getModules(req, ctx) {
      const refs = req.moduleRefs.map(parseRef);
      const authorize = getAuthorize(ctx);
      for (const ref of refs) await upstream.resource(ref, authorize, "module");
      const rows = await modules.getModules(refs, authorize);
      return { modules: rows.map(moduleMessage) };
    },
    async listModules(req, ctx) {
      const authorize = getAuthorize(ctx);
      const ownerRefs = req.ownerRefs.map(parseRef);
      const result = await modules.listModules(
        {
          ownerRefs,
          order: mapOrder(req.order),
          pageSize: req.pageSize,
          pageToken: req.pageToken,
        },
        authorize,
        upstream.assertNamedOwnerAllowed,
      );
      return { modules: result.values.map(moduleMessage), nextPageToken: result.nextPageToken };
    },
    async createModules(req, ctx) {
      const values = req.values.map(({ ownerRef, name, visibility, defaultLabelName, description, url }) => ({
        ownerRef: parseRef(ownerRef), name, visibility, defaultLabelName, description, url,
      }));
      const rows = await modules.createModules(values, getAuthorize(ctx), upstream.assertCreateWritable);
      return { modules: rows.map(moduleMessage) };
    },
    async updateModules(req, ctx) {
      const authorize = getAuthorize(ctx);
      for (const { moduleRef, state, visibility, defaultLabelName, description, url } of req.values) {
        await upstream.assertWritable(parseRef(moduleRef), (target) => authorize({
          action: "module.update", ...target,
          changes: {
            ...(state !== undefined && { deprecated: state === ModuleState.DEPRECATED }),
            ...(visibility !== undefined && { visibility: moduleVisibility(visibility) }),
            ...(defaultLabelName !== undefined && { defaultLabelName }),
            ...(description !== undefined && { description }),
            ...(url !== undefined && { url }),
          },
        }));
      }
      const rows = await modules.updateModules(
        req.values.map(({ moduleRef, state, visibility, defaultLabelName, description, url }) => ({
          moduleRef: parseRef(moduleRef),
          deprecated: state === undefined ? undefined : state === ModuleState.DEPRECATED,
          visibility,
          defaultLabelName,
          description,
          url,
        })),
        getAuthorize(ctx),
      );
      return { modules: rows.map(moduleMessage) };
    },
    async deleteModules(req, ctx) {
      const refs = req.moduleRefs.map(parseRef);
      const authorize = getAuthorize(ctx);
      for (const ref of refs)
        await upstream.assertWritable(ref, (target) => authorize({ action: "module.delete", ...target }));
      await modules.deleteModules(refs, getAuthorize(ctx));
      return {};
    },
  });
}
