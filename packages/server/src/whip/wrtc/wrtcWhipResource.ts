import { v4 as uuidv4 } from "uuid";
import { SessionDescription, parse } from 'sdp-transform'
import { WhipResource, WhipResourceIceServer } from "../whipResource";
import { MediaStreamsInfo } from '../../mediaStreamsInfo'
import { BroadcasterClientSfuPair } from "../../broadcasterClient";
import { formatStrongEntityTag, normalizeEntityTag, WILDCARD_ENTITY_TAG } from "../entityTag";

const ICE_TRICKLE_TIMEOUT = process.env.ICE_TRICKLE_TIMEOUT ? parseInt(process.env.ICE_TRICKLE_TIMEOUT) : 2000;

interface IceCredentials {
  ufrag: string;
  pwd: string
}

export class WrtcWhipResource implements WhipResource {
  protected sdpOffer: string;
  protected pc: any;

  private resourceId: string;
  private localSdp: string;
  private remoteSdp: string;
  private iceServers: WhipResourceIceServer[];
  private iceCount: number;
  private iceCredentials: IceCredentials | undefined = undefined;
  private eTag: string | undefined = undefined;

  constructor(sdpOffer: string, iceServers?: WhipResourceIceServer[], pcFactory?: () => any) {
    this.sdpOffer = sdpOffer;
    this.iceServers = iceServers || [];
    if (pcFactory) {
      this.pc = pcFactory();
    } else {
      // Lazy-load the native binary only when no mock factory is provided.
      // This prevents @koush/wrtc from being required (and compiled) in CI
      // environments where tests inject a mock peer connection.
      const { RTCPeerConnection } = require("@koush/wrtc");
      this.pc = new RTCPeerConnection({
        sdpSemantics: "unified-plan",
        iceServers: this.iceServers,
      });
    }

    this.resourceId = uuidv4();
    this.pc.oniceconnectionstatechange = e => this.log(`iceconnection=${this.pc.iceConnectionState}`);
    this.pc.onicegatheringstatechange = e => this.log(`icegathering=${e.target.iceGatheringState}`);
    this.pc.onicecandidateerror = e => this.log(`icecandidate=${e.url} returned an error with code ${e.errorCode}: ${e.errorText}`);
    this.pc.onconnectionstatechange = async (e) => await this.handleConnectionStateChange();
    this.iceCount = 0;
  }

  async connect() {
  }

  protected log(...args: any[]) {
    console.log(`[${this.resourceId}]:`, ...args);
  }

  protected onIceConnectionStateChange(e) {
    this.log(`${this.pc.iceConnectionState}`);
  }

  async beforeAnswer() { }

  async sdpAnswer(): Promise<string> {
    this.log("Received offer from sender");

    await this.pc.setRemoteDescription({
      type: "offer",
      sdp: this.sdpOffer,
    });
    this.remoteSdp = this.sdpOffer;
    const parsedOffer: SessionDescription | undefined = this.remoteSdp && parse(this.remoteSdp);
    if (parsedOffer && parsedOffer.iceUfrag && parsedOffer.icePwd) {
      this.iceCredentials = {
        pwd: parsedOffer.icePwd,
        ufrag: parsedOffer.iceUfrag
      };

    } else if (parsedOffer &&
      parsedOffer.media.length !== 0 &&
      parsedOffer.media[0].iceUfrag &&
      parsedOffer.media[0].icePwd) {

      this.iceCredentials = {
        pwd: parsedOffer.media[0].icePwd,
        ufrag: parsedOffer.media[0].iceUfrag
      };
    }

    this.log(`ICE credentials ${JSON.stringify(this.iceCredentials)}`);
    this.eTag = this.makeETag();

    await this.beforeAnswer();
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);

    await this.waitUntilIceGatheringStateComplete();
    this.localSdp = this.pc.localDescription.sdp;

    this.log("Returning answer back to sender");
    return this.localSdp;
  }

  async onconnect(state) {
  }

  async ondisconnect(state) {
  }

  assignBroadcasterClients(broadcasterClientSfuPairs: BroadcasterClientSfuPair[]) {
    // no op
  }

  setOriginSfuUrl(url: string) {
  }

  getIceServers(): WhipResourceIceServer[] {
    return this.iceServers;
  }

  private async handleConnectionStateChange() {
    this.log(`peerconnection=${this.pc.connectionState}`);
    switch (this.pc.connectionState) {
      case "connected":
        await this.onconnect(this.pc.connectionState);
        break;
      case "disconnected":
        break;
      case "failed":
        await this.ondisconnect(this.pc.connectionState);
        this.destroy();
        break;
      case "closed":
        break;
    }
  }

  private async waitUntilIceGatheringStateComplete() {
    if (this.pc.iceGatheringState === "complete") {
      return;
    }

    const p: Promise<void> = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pc.removeEventListener("icecandidate", onIceCandidate);
        if (this.iceCount > 0) {
          this.log(`ICE gathering timed out but we have ${this.iceCount} so send what we have.`);
          resolve();
        } else {
          reject(new Error("Timed out waiting for host candidates"));
        }
      }, ICE_TRICKLE_TIMEOUT);
      const onIceCandidate = ({ candidate }) => {
        if (!candidate) {
          clearTimeout(t);
          this.pc.removeEventListener("icecandidate", onIceCandidate);
          this.log(`ICE candidates gathered`);
          resolve();
        } else {
          this.log(`Got candidate=${candidate.candidate}`);
          this.iceCount++;
        }
      };
      this.pc.addEventListener("icecandidate", onIceCandidate);
    });
    await p;
  }

  private makeETag(): string | undefined {
    if (!this.iceCredentials) {
      return undefined;
    }
    return `${this.iceCredentials.ufrag}:${this.iceCredentials.pwd}`;
  }

  getId() {
    return this.resourceId;
  }

  /** The ETag response header value: a quoted strong entity-tag (RFC 9110 §8.8.3). */
  getETag(): string | undefined {
    return formatStrongEntityTag(this.eTag);
  }

  getType() {
    return "base";
  }

  asObject(): any {
    return {
      id: this.resourceId,
      localSdp: this.localSdp,
      remoteSdp: this.remoteSdp,
    };
  }

  async patch(body: string, eTag?: string): Promise<number> {
    // RFC 9725 §4.3.1: 428 for a missing entity-tag, 412 for a non-matching one.
    // Strong comparison of the opaque values (RFC 9110 §8.8.3.2, §13.1.1).
    const requestTag = normalizeEntityTag(eTag);
    if (requestTag === undefined) {
      this.log('entity-tag missing');
      return Promise.resolve(428);
    }
    if (requestTag === WILDCARD_ENTITY_TAG) {
      // If-Match: * signals an ICE restart (RFC 9725 §4.3.3). This resource
      // supports Trickle ICE but not ICE restarts, so RFC 9725 §4.3.1 requires
      // "422 Unprocessable Content".
      this.log('ICE restart not supported');
      return Promise.resolve(422);
    }
    if (this.eTag === undefined || requestTag !== this.eTag) {
      this.log('entity-tag mismatch');
      return Promise.resolve(412);
    }

    const parsedSdp = parse(body);

    if (!parsedSdp ||
      parsedSdp.media.length === 0 ||
      !parsedSdp.media[0].candidates ||
      parsedSdp.media[0].candidates.length === 0) {

      this.log(`Malformed patch content: ${body}`);
      return Promise.resolve(400);
    }

    const searchResult = body.match(/a=candidate.*\r\n/);
    if (searchResult.length === 1) {
      const candidateString = searchResult[0];
      this.log(`Got remote ICE candidate ${candidateString}`);
      await this.pc.addIceCandidate({ candidate: candidateString });
    }

    return Promise.resolve(204);
  }

  getMediaStreams(): MediaStreamsInfo {
    return {
      audio: {
        ssrcs: []
      },
      video: {
        ssrcs: [],
        ssrcGroups: []
      }
    };
  }

  destroy() {
    this.log("Destroy requested and closing peer");
    this.pc.close();
  }
}
