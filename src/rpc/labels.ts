import type { createUpstream } from "../upstream.js";
import type { ConnectRouter } from "@connectrpc/connect";
import {
  LabelService,
  ListLabelHistoryRequest_Order,
  ListLabelsRequest_ArchiveFilter,
} from "../gen/buf/registry/module/v1/label_service_pb.js";
import type { moduleTarget } from "../services/refs.js";
import type { createLabels } from "../services/labels.js";
import { commitMessage, labelMessage } from "../wire.js";
import { mapOrder, parseRef, parseResourceRef, type GetAuthorize } from "./inputs.js";

function mapArchiveFilter(filter: ListLabelsRequest_ArchiveFilter) {
  switch (filter) {
    case ListLabelsRequest_ArchiveFilter.ALL:
      return "all";
    case ListLabelsRequest_ArchiveFilter.ARCHIVED_ONLY:
      return "archived";
    default:
      return "unarchived";
  }
}

export function registerLabels(
  router: ConnectRouter,
  labels: ReturnType<typeof createLabels>,
  getAuthorize: GetAuthorize,
  upstream: ReturnType<typeof createUpstream>,
) {
  router.service(LabelService, {
    async getLabels(req, ctx) {
      const refs = req.labelRefs.map(parseRef);
      const authorize = getAuthorize(ctx);
      for (const ref of refs) {
        if (ref?.case !== "name") continue;
        const { owner, module, label } = ref.value;
        await upstream.resource({
          case: "name", value: { owner, module, child: { case: "labelName", value: label } },
        }, authorize, "resource");
      }
      const rows = await labels.getLabels(refs, authorize);
      return { labels: rows.map(({ label, mod }) => labelMessage(label, mod)) };
    },
    async listLabels(req, ctx) {
      await upstream.assertNamedModuleAllowed(parseResourceRef(req.resourceRef), getAuthorize(ctx));
      const result = await labels.listLabels(
        {
          resourceRef: parseResourceRef(req.resourceRef),
          order: mapOrder(req.order),
          nameQuery: req.nameQuery,
          archiveFilter: mapArchiveFilter(req.archiveFilter),
          filterByCommitChecks: req.commitCheckStatuses.length > 0,
          pageSize: req.pageSize,
          pageToken: req.pageToken,
        },
        getAuthorize(ctx),
      );
      return {
        labels: result.labels.map((label) => labelMessage(label, result.mod)),
        nextPageToken: result.nextPageToken,
      };
    },
    async listLabelHistory(req, ctx) {
      await upstream.assertNamedModuleAllowed(parseRef(req.labelRef), getAuthorize(ctx));
      const result = await labels.listLabelHistory(
        {
          labelRef: parseRef(req.labelRef),
          ascending: req.order === ListLabelHistoryRequest_Order.ASC,
          startCommitId: req.startCommitId,
          filterByCommitChecks: req.commitCheckStatuses.length > 0,
          pageSize: req.pageSize,
          pageToken: req.pageToken,
        },
        getAuthorize(ctx),
      );
      return {
        values: result.commits.map((row) => ({ commit: commitMessage(row, result.mod) })),
        nextPageToken: result.nextPageToken,
      };
    },
    async createOrUpdateLabels(req, ctx) {
      for (const { labelRef, commitId } of req.values) {
        const ref = parseRef(labelRef);
        const authorize = getAuthorize(ctx);
        const authorizeUpdate = (
          target: ReturnType<typeof moduleTarget>,
          label?: string,
        ) => authorize({
          action: "label.update", ...target, commitId,
          label: ref?.case === "name" ? ref.value.label : label ?? "",
        });
        await upstream.assertWritable(ref, authorizeUpdate, "label");
        await upstream.assertCommitWritable(commitId, authorizeUpdate);
      }
      const rows = await labels.createOrUpdateLabels(
        req.values.map(({ commitId, labelRef }) => ({ commitId, labelRef: parseRef(labelRef) })),
        getAuthorize(ctx),
      );
      return { labels: rows.map(({ label, mod }) => labelMessage(label, mod)) };
    },
    async archiveLabels(req, ctx) {
      const refs = req.labelRefs.map(parseRef);
      const authorize = getAuthorize(ctx);
      for (const ref of refs) await upstream.assertWritable(ref, (target, label) => authorize({
        action: "label.archive", ...target, label: ref?.case === "name" ? ref.value.label : label ?? "",
      }), "label");
      await labels.archiveLabels(refs, authorize);
      return {};
    },
    async unarchiveLabels(req, ctx) {
      const refs = req.labelRefs.map(parseRef);
      const authorize = getAuthorize(ctx);
      for (const ref of refs) await upstream.assertWritable(ref, (target, label) => authorize({
        action: "label.unarchive", ...target, label: ref?.case === "name" ? ref.value.label : label ?? "",
      }), "label");
      await labels.unarchiveLabels(refs, authorize);
      return {};
    },
  });
}
