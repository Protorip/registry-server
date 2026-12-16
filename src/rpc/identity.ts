import type { createUpstream } from "../upstream.js";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import type { ConnectRouter, HandlerContext } from "@connectrpc/connect";
import { UnauthenticatedError } from "../errors.js";
import { AuthnService } from "../gen/buf/alpha/registry/v1alpha1/authn_pb.js";
import { OwnerService } from "../gen/buf/registry/owner/v1/owner_service_pb.js";
import { UserService } from "../gen/buf/registry/owner/v1/user_service_pb.js";
import type { createOwners } from "../services/owners.js";
import { parseRef, type GetAuthorize } from "./inputs.js";

export function registerIdentity(
  router: ConnectRouter,
  owners: ReturnType<typeof createOwners>,
  getAuthorize: GetAuthorize,
  upstream: ReturnType<typeof createUpstream>,
) {
  async function currentUserName(ctx: HandlerContext) {
    const result = await getAuthorize(ctx)({ action: "identity.read" });
    if (!result?.actor?.trim()) throw new UnauthenticatedError("Authentication required");
    return result.actor;
  }

  router.service(AuthnService, {
    async getCurrentUser(_, ctx) {
      return { user: { username: await currentUserName(ctx) } };
    },
  });

  router.rpc(UserService.method.getCurrentUser, async (_, ctx) => ({
    user: { name: await currentUserName(ctx) },
  }));

  router.service(OwnerService, {
    async getOwners(req, ctx) {
      const refs = req.ownerRefs.map(parseRef);
      const authorize = getAuthorize(ctx);
      for (const ref of refs) await upstream.owner(ref, authorize);
      const rows = await owners.getOwners(refs, authorize);
      return {
        owners: rows.map((owner) => ({
          value: {
            case: "organization",
            value: {
              id: owner.id,
              name: owner.slug,
              createTime: timestampFromMs(owner.create_time),
              updateTime: timestampFromMs(owner.update_time),
            },
          },
        })),
      };
    },
  });
}
