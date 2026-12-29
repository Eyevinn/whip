import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createWHIPResourceFromType, WHIPResourceParams } from "./whipResourceFactory";
import { WhipResource, WhipResourceIceServer } from "./whipResource";
import { entityTagFromRequestHeaders } from "./entityTag";

const TRICKLE_ICE_SDPFRAG = "application/trickle-ice-sdpfrag";

const isTrickleIceSdpFrag = (contentType: string | undefined): boolean => {
  if (!contentType) {
    return false;
  }
  return contentType.split(";")[0].trim().toLowerCase() === TRICKLE_ICE_SDPFRAG;
};

type WHIPRequest = FastifyRequest<{
  Params: {
    type: string;
    resourceId: string;
  },
  Querystring: {
    channelId?: string;
    b64json?: string; // base64 encoded json
  }
}>

export default async function(fastify: FastifyInstance, opts) {
  const API_KEY = process.env.NODE_ENV === "development" ? "devkey" : process.env.API_KEY;

  const addIceLinks = (iceServers: WhipResourceIceServer[], auth): string[] => {
    if (API_KEY && iceServers.length > 0 && auth === API_KEY) {
      // Only include ICE server config when provided authorization key is correct
      let iceLinks = [];
      iceServers.forEach((ice) => {
        let iceLink = ice.urls + ";";
        iceLink += ` rel="ice-server";`;
        if (ice.username) {
          iceLink += ` username="${ice.username}";`;
        }
        if (ice.credential) {
          iceLink += ` credential: "${ice.credential}"; credential-type: "password";`;
        }
        iceLinks.push(iceLink);
      });
      return iceLinks;
    }
    return [];
  };

  fastify.addHook('onRequest', async (request, reply) => {
    if (request.method === "POST") {
      if (API_KEY && (request.headers.authorization !== `Bearer ${API_KEY}` && request.headers.authorization !== API_KEY)) {
        reply.code(401);
        throw new Error("Unauthorized");
      }
    }
  });

  fastify.post("/whip/:type", {}, async (request: WHIPRequest, reply: FastifyReply) => {
    try {
      const type = request.params.type;
      const whipResourceParams = request.query;

      const resource = createWHIPResourceFromType(type,
        whipResourceParams,
        <string>request.body,
        opts.instance.getEnabledPlugins(),
        opts.instance.getIceServers(),
        opts.instance.getSfuApiKey());
      opts.instance.addResource(resource);

      if (opts.instance.hasBroadcasterClient()) {
        resource.assignBroadcasterClients(opts.instance.getBroadcasterClientSfuPairs());
      }
      resource.setOriginSfuUrl(opts.instance.getOriginSfuUrl());

      await resource.connect();
      const sdpAnswer = await resource.sdpAnswer();

      let locationUrl;
      // If no hostname is configured we return relative WHIP resource URL
      if (opts.instance.getServerAddress()) {
        locationUrl = `${opts.instance.getServerAddress()}${opts.prefix}/whip/${type}/${resource.getId()}`;
      } else {
        locationUrl = `${opts.prefix}/whip/${type}/${resource.getId()}`;
      }
      reply.headers({
        "Content-Type": "application/sdp",
        "Location": locationUrl,
        "ETag": resource.getETag()
      });

      const links = addIceLinks(resource.getIceServers(), request.headers["authorization"]);
      reply.header("Link", links);
      reply.code(201).send(sdpAnswer);
    } catch (e) {
      console.error(e);
      const err = new Error("Exception thrown when trying to create a WHIP resource");
      reply.code(500).send(err.message);
    }
  });

  fastify.options("/whip/:type", {}, async (request: WHIPRequest, reply: FastifyReply) => {
    try {
      reply.header("Accept-Post", "application/sdp");
      reply.header("Link",
        addIceLinks(opts.instance.getIceServers(), request.headers["authorization"]));
      reply.code(200).send();
    } catch (e) {
      console.error(e);
      const err = new Error("Exception thrown");
      reply.code(500).send(err.message);
    }
  });

  fastify.get("/whip", {}, async (request: WHIPRequest, reply: FastifyReply) => {
    try {
      reply.code(200).send(opts.instance.listResources().map(r => opts.prefix + "/whip/" + r.type + "/" + r.id));
    } catch (e) {
      console.error(e);
      const err = new Error("Exception thrown when trying to list WHIP resources");
      reply.code(500).send(err.message);
    }
  });

  fastify.delete("/whip/:type/:resourceId", {}, async (request: WHIPRequest, reply: FastifyReply) => {
    try {
      const { resourceId } = request.params;
      await opts.instance.deleteResource(resourceId);
      reply.code(200).send("OK");
    } catch (e) {
      console.error(e);
      const err = new Error("Exception thrown when trying to delete WHIP resource");
      reply.code(500).send(err.message);
    }
  });

  fastify.patch("/whip/:type/:resourceId", {
    // RFC 9725 §4.3.1: a PATCH whose content type is not
    // application/trickle-ice-sdpfrag MUST be rejected with a 4xx response.
    // Checked in onRequest so it happens before body parsing and before any
    // resource code runs.
    onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
      if (!isTrickleIceSdpFrag(request.headers["content-type"])) {
        reply.code(415).send();
        return reply;
      }
    },
  }, async (request: WHIPRequest, reply: FastifyReply) => {
    const { resourceId } = request.params;
    const body = <string>request.body;

    try {
      // RFC 9725 §4.3.1 / Figure 3: the entity-tag is sent in If-Match. The
      // legacy ETag request header is accepted as a fallback for older clients.
      const eTag = entityTagFromRequestHeaders(request.headers);
      const statusCode = await opts.instance.patchResource(resourceId, body, eTag);
      // RFC 9725 §4.3.2: a trickle (non-restart) PATCH gets "204 No Content"
      // without a body and without an ETag header.
      reply.code(statusCode).send();
    } catch (e) {
      console.error(e);
      reply.code(500).send();
    }
  });

  fastify.get("/whip/:type", {}, async (request: WHIPRequest, reply: FastifyReply) => {
    reply.code(405).send("reserved");
  });

  fastify.put("/whip/:type", {}, async (request: WHIPRequest, reply: FastifyReply) => {
    reply.code(405).send("reserved");
  });

  fastify.get("/whip/:type/:resourceId", {}, async (request: WHIPRequest, reply: FastifyReply) => {
    reply.code(405).send("reserved");
  });

  fastify.post("/whip/:type/:resourceId", {}, async (request: WHIPRequest, reply: FastifyReply) => {
    reply.code(405).send("reserved");
  });

  fastify.put("/whip/:type/:resourceId", {}, async (request: WHIPRequest, reply: FastifyReply) => {
    reply.code(405).send("reserved");
  });
}
