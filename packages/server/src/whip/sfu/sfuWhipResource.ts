import { WhipResource, WhipResourceIceServer, IANA_PREFIX } from "../whipResource";
import { MediaStreamsInfo, MediaStreamsInfoSsrc } from '../../mediaStreamsInfo'
import { parse, SessionDescription, write } from 'sdp-transform'
import { v4 as uuidv4 } from "uuid";
import { SmbEndpoint, SmbEndpointDescription, SmbVideoStream } from "../../smb/smbProtocol";
import { ISmbProtocol } from "../../smb/ISmbProtocol";
import { clearTimeout } from "timers";
import { BroadcasterClientSfuPair } from '../../broadcasterClient';

interface EgressResource {
  broadcasterClientSfuPair: BroadcasterClientSfuPair;
  sfuResourceId?: string;
}

export class SfuWhipResource implements WhipResource {
  private resourceId: string;
  private egressResources: EgressResource[] = [];
  private sfuOriginResourceId?: string = undefined;
  private offer: string;
  private answer?: string = undefined;
  private smbOriginUrl?: string = undefined;
  private channelId?: string = undefined;
  private eTag: string;
  private mediaStreams: MediaStreamsInfo;
  private smbProtocol: ISmbProtocol;
  private channelHealthTimeout?: NodeJS.Timeout;

  constructor(smbProtocolFactory: (apiKey: string | undefined) => ISmbProtocol, sdpOffer: string, channelId?: string, apiKey?: string) {
    this.resourceId = uuidv4();
    this.offer = sdpOffer;
    this.channelId = channelId ? channelId : this.getId();
    this.eTag = uuidv4();

    this.mediaStreams = {
      audio: {
        ssrcs: []
      },
      video: {
        ssrcs: [],
        ssrcGroups: []
      }
    };

    this.smbProtocol = smbProtocolFactory(apiKey);
  }

  async connect() {
    if (!this.smbOriginUrl) {
      const error = 'No origin SFU configured';
      console.error(error);
      throw error;
    }

    await this.setupSfu();

    this.egressResources.forEach(async (element) => {
      console.log(`connect element ${JSON.stringify(element)}`);
      try {
        await element.broadcasterClientSfuPair.client.createChannel(this.channelId, element.sfuResourceId, this.mediaStreams);
      } catch (e) {
        console.log(`Delete and retry creating channel ${this.channelId} on egress`);
        await element.broadcasterClientSfuPair.client.removeChannel(this.channelId);
        await element.broadcasterClientSfuPair.client.createChannel(this.channelId, element.sfuResourceId, this.mediaStreams);
      }
    });
      
    // Delay the first health check to give ICE time to connect before evaluating state
    this.channelHealthTimeout = setTimeout(() => {
      this.checkChannelHealth();
    }, 15000);
  }

  private async checkChannelHealth() {
    try {
      const result = await this.smbProtocol.getConferences(this.smbOriginUrl);
      if (result.find(element => element === this.sfuOriginResourceId) === undefined) {
        console.log(`SFU resource does not exist, deleting channel ${this.channelId}`);
        for (const element of this.egressResources) {
          try { await element.broadcasterClientSfuPair.client.removeChannel(this.channelId); } catch (_) { /* best effort */ }
        }
        return;
      } else {
        const endpoints: SmbEndpoint[] = await this.smbProtocol.getEndpoints(this.smbOriginUrl, this.sfuOriginResourceId);
        if (endpoints.find((e: SmbEndpoint) => e.id == 'ingest' && e.iceState == 'FAILED')) {
          // Ingest endpoint is in failed state, delete the channel
          console.log(`Ingest ICE FAILED on channel ${this.channelId}, cleaning up`);
          for (const endpoint of endpoints) {
            try { await this.smbProtocol.deleteEndpoint(this.smbOriginUrl, this.sfuOriginResourceId, endpoint.id); } catch (_) { /* best effort */ }
          }
          for (const element of this.egressResources) {
            try { await element.broadcasterClientSfuPair.client.removeChannel(this.channelId); } catch (_) { /* best effort */ }
          }
          return;
        }
      }
    } catch (error) {
      console.log(`SFU not responding, deleting channel ${this.channelId}`);
      for (const element of this.egressResources) {
        try { await element.broadcasterClientSfuPair.client.removeChannel(this.channelId); } catch (_) { /* best effort */ }
      }
      return;
    }

    this.channelHealthTimeout = setTimeout(() => {
      this.checkChannelHealth();
    }, 10000);
  }

  private createAnswer(endpointDescription: SmbEndpointDescription) {
    const parsedSDP = parse(this.offer);

    parsedSDP.origin.sessionVersion++;
    parsedSDP['extmapAllowMixed'] = undefined;

    if (!parsedSDP.msidSemantic) {
      parsedSDP.msidSemantic = {
        semantic: 'WMS',
        token: ''
      };
    }

    let bundleGroupMids = '';
    const transport = endpointDescription['bundle-transport'];
    let candidatesAdded = false;

    for (let media of parsedSDP.media) {
      bundleGroupMids = bundleGroupMids === '' ? `${media.mid}` : `${bundleGroupMids} ${media.mid}`

      media['iceOptions'] = undefined;
      media.iceUfrag = transport.ice.ufrag;
      media.icePwd = transport.ice.pwd;
      media.fingerprint = {
        type: transport.dtls.type,
        hash: transport.dtls.hash
      };
      media.setup = media.setup === 'actpass' ? 'active' : 'actpass';
      media.ssrcGroups = undefined;
      media.ssrcs = undefined;
      media.msid = undefined;
      media.candidates = undefined;
      media.port = 9;
      media.rtcp = {
        port: 9,
        netType: 'IN',
        ipVer: 4,
        address: '0.0.0.0'
      }

      if (!candidatesAdded) {
        media.candidates = transport.ice.candidates.map(candidate => {
          return {
            foundation: candidate.foundation,
            component: candidate.component,
            transport: candidate.protocol,
            priority: candidate.priority,
            ip: candidate.ip,
            port: candidate.port,
            type: candidate.type,
            raddr: candidate['rel-addr'],
            rport: candidate['rel-port'],
            generation: candidate.generation,
            'network-id': candidate.network
          };
        });

        candidatesAdded = true;
      }

      if (media.type === 'audio') {
        media.rtp = media.rtp.filter(rtp => rtp.codec.toLowerCase() === 'opus');
        const opusRtp = media.rtp.at(0);
        if (!opusRtp) continue;
        let opusPayloadType = opusRtp.payload;

        media.fmtp = media.fmtp.filter(fmtp => fmtp.payload === opusPayloadType);
        media.payloads = `${opusPayloadType}`;

        media.ext = media.ext && media.ext.filter(ext => ext.uri === 'urn:ietf:params:rtp-hdrext:ssrc-audio-level' ||
          ext.uri === 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time');

        media.direction = 'recvonly';
        media.rtcpFb = undefined;

      } else if (media.type === 'video') {
        const vp8Codec = media.rtp.find(rtp => rtp.codec === 'VP8');
        if (vp8Codec) {
          const vp8PayloadType = vp8Codec.payload;

          const rtxFmtp = media.fmtp.find(fmtp => fmtp.config === `apt=${vp8PayloadType}`);
          const vp8RtxPayloadType = rtxFmtp?.payload;

          media.rtp = media.rtp.filter(rtp => rtp.payload === vp8PayloadType || (vp8RtxPayloadType && rtp.payload === vp8RtxPayloadType));

          media.fmtp = media.fmtp.filter(fmtp => fmtp.payload === vp8PayloadType || (vp8RtxPayloadType && fmtp.payload === vp8RtxPayloadType));
          media.payloads = vp8RtxPayloadType ? `${vp8PayloadType} ${vp8RtxPayloadType}` : `${vp8PayloadType}`;
          media.rtcpFb = media.rtcpFb.filter(rtcpFb => rtcpFb.payload === vp8PayloadType && (rtcpFb.type === 'goog-remb' || rtcpFb.type === 'nack'));
        }
        media.setup = 'active';

        media.ext = media.ext && media.ext.filter(ext => ext.uri === 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time' ||
          ext.uri === 'urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id');

        media.direction = 'recvonly';

        media.ssrcGroups = undefined;
      }
    }

    parsedSDP.groups = [{
      type: 'BUNDLE',
      mids: bundleGroupMids
    }];

    this.answer = write(parsedSDP);
  }

  private async setupOriginAsEdge(ingestorOffer: SessionDescription): Promise<string> {
    let audioSsrc: string | undefined = undefined;
    let videoMainSsrc: string | undefined = undefined;
    let videoRtxSsrc: string | undefined = undefined;
    let videoMediaStream: string | undefined = undefined;

    let offerAudio = ingestorOffer.media.find(element => element.type === 'audio');
    if (offerAudio && offerAudio.ssrcs) {
      audioSsrc = offerAudio.ssrcs.at(0)?.id.toString();
    }

    let offerVideo = ingestorOffer.media.find(element => element.type === 'video');
    if (offerVideo && offerVideo.ssrcs) {
      let ssrcs = offerVideo.ssrcs.filter(element => element.attribute === 'msid' && element.value);
      videoMainSsrc = ssrcs.at(0)?.id.toString();
      videoRtxSsrc = ssrcs.at(1) && ssrcs.at(1).id.toString();

      let mainMsid = ssrcs.filter(element => element.id == videoMainSsrc);
      if (mainMsid.length !== 0) {
        let msidSplit = mainMsid[0].value.split(' ');
        if (msidSplit.length === 2) {
          videoMediaStream = msidSplit[0];
        }
      }
    }

    console.log(`Edge forward audio ${audioSsrc}, video ${videoMainSsrc} ${videoRtxSsrc} ${videoMediaStream}`);
    const originEdgeEndpointId = 'origin_edge_out';
    const originEdgeEndpointDesc = await this.smbProtocol.allocateEndpoint(
      this.smbOriginUrl,
      this.sfuOriginResourceId,
      originEdgeEndpointId,
      offerAudio !== undefined,
      offerVideo !== undefined,
      false);

    if (offerAudio) {
      originEdgeEndpointDesc.audio.ssrcs = [parseInt(audioSsrc)];
    }

    if (offerVideo) {
      originEdgeEndpointDesc.video["payload-types"][0].id = offerVideo.rtp[0].payload;
      originEdgeEndpointDesc.video["payload-types"][0].name = offerVideo.rtp[0].codec;
      if (offerVideo.rtp[1]) {
        originEdgeEndpointDesc.video["payload-types"][1].id = offerVideo.rtp[1].payload;
        originEdgeEndpointDesc.video["payload-types"][1].parameters = { 'apt': offerVideo.rtp[0].payload.toString() };        
      } else {
        originEdgeEndpointDesc.video["payload-types"] = originEdgeEndpointDesc.video["payload-types"].filter(pt => pt.name !== 'rtx');
      }
      originEdgeEndpointDesc.video["rtp-hdrexts"] = [];
      offerVideo.ext && offerVideo.ext.forEach(ext => originEdgeEndpointDesc.video["rtp-hdrexts"].push({ id: ext.value, uri: ext.uri }));

      originEdgeEndpointDesc.video["payload-types"].forEach(payloadType => {
        const rtcpFbs = offerVideo.rtcpFb.filter(element => element.payload === payloadType.id);
        payloadType["rtcp-fbs"] = rtcpFbs.map(rtcpFb => {
          return {
            type: rtcpFb.type,
            subtype: rtcpFb.subtype
          };
        });
      });
    }

    if (offerVideo && videoMainSsrc && videoMediaStream) {
      if (videoRtxSsrc) {
        let videoStreamId = offerVideo.ssrcs.at

        originEdgeEndpointDesc.video.streams = [
          {
            sources: [{ main: parseInt(videoMainSsrc), feedback: parseInt(videoRtxSsrc) }],
            id: videoMediaStream,
            content: 'video'
          }
        ];
      } else {
        originEdgeEndpointDesc.video.streams = [
          {
            sources: [{ main: parseInt(videoMainSsrc) }],
            id: videoMediaStream,
            content: 'video'
          }
        ];
      }
    }
    
    console.log(`Configuring origin edge with\n${JSON.stringify(originEdgeEndpointDesc)}`);

    this.smbProtocol.configureEndpoint(this.smbOriginUrl, this.sfuOriginResourceId, originEdgeEndpointId, originEdgeEndpointDesc);

    return this.sfuOriginResourceId;
  }
  
  private async setupEdgeSfu(smbEdgeUrl: string, ingestorOffer: SessionDescription): Promise<string> {
    let sfuEdgeResourceId = await this.smbProtocol.allocateConference(smbEdgeUrl);

    let audioSsrc: string | undefined = undefined;
    let videoMainSsrc: string | undefined = undefined;
    let videoRtxSsrc: string | undefined = undefined;
    let videoMediaStream: string | undefined = undefined;

    let offerAudio = ingestorOffer.media.find(element => element.type === 'audio');
    if (offerAudio && offerAudio.ssrcs) {
      audioSsrc = offerAudio.ssrcs.at(0)?.id.toString();
    }

    let offerVideo = ingestorOffer.media.find(element => element.type === 'video');
    if (offerVideo && offerVideo.ssrcs) {
      let ssrcs = offerVideo.ssrcs.filter(element => element.attribute === 'msid' && element.value);
      videoMainSsrc = ssrcs.at(0)?.id.toString();
      videoRtxSsrc = ssrcs.at(1)?.id.toString();

      let mainMsid = ssrcs.filter(element => element.id == videoMainSsrc);
      if (mainMsid.length !== 0) {
        let msidSplit = mainMsid[0].value.split(' ');
        if (msidSplit.length === 2) {
          videoMediaStream = msidSplit[0];
        }
      }
    }

    console.log(`Edge forward audio ${audioSsrc}, video ${videoMainSsrc} ${videoRtxSsrc} ${videoMediaStream}`);

    const edgeEndpointDesc = await this.smbProtocol.allocateEndpoint(
      smbEdgeUrl,
      sfuEdgeResourceId,
      'forward_edge_in',
      offerAudio !== undefined,
      offerVideo !== undefined,
      false);

    const originOutEndpointId = uuidv4();

    const originEndpointDesc = await this.smbProtocol.allocateEndpoint(
      this.smbOriginUrl,
      this.sfuOriginResourceId,
      originOutEndpointId,
      offerAudio !== undefined,
      offerVideo !== undefined,
      false);

    if (offerAudio) {
      originEndpointDesc.audio.ssrcs = [parseInt(audioSsrc)];
    }

    if (offerVideo && videoMainSsrc && videoRtxSsrc && videoMediaStream) {
      let videoStreamId = offerVideo.ssrcs.at

      originEndpointDesc.video.streams = [
        {
          sources: [{ main: parseInt(videoMainSsrc), feedback: parseInt(videoRtxSsrc) }],
          id: videoMediaStream,
          content: 'video'
        }
      ];
    }

    if (offerAudio) {
      edgeEndpointDesc.audio.ssrcs = [];
    }
    edgeEndpointDesc.video.streams = [];
    edgeEndpointDesc['bundle-transport'].dtls.setup = 'active';

    console.log(`Configuring edge with\n${JSON.stringify(originEndpointDesc)}`);
    console.log(`Configuring origin with\n${JSON.stringify(edgeEndpointDesc)}`);

    this.smbProtocol.configureEndpoint(smbEdgeUrl, sfuEdgeResourceId, 'forward_edge_in', originEndpointDesc);
    this.smbProtocol.configureEndpoint(this.smbOriginUrl, this.sfuOriginResourceId, originOutEndpointId, edgeEndpointDesc);

    return sfuEdgeResourceId;
  }

  private async setupSfu() {
    this.sfuOriginResourceId = await this.smbProtocol.allocateConference(this.smbOriginUrl);

    const parsedOffer = parse(this.offer);

    const endpointDescription = await this.smbProtocol.allocateEndpoint(
      this.smbOriginUrl,
      this.sfuOriginResourceId,
      'ingest',
      parsedOffer.media.find(element => element.type === 'audio') !== undefined,
      parsedOffer.media.find(element => element.type === 'video') !== undefined,
      parsedOffer.media.find(element => element.type === 'application') !== undefined);

    this.createAnswer(endpointDescription);

    // Add information from the WHIP client offer to the SFU endpoint description
    const transport = endpointDescription['bundle-transport'];
    const offerMediaDescription = parsedOffer.media[0];
    transport.dtls.setup = offerMediaDescription.setup || parsedOffer.setup;
    transport.dtls.type = offerMediaDescription.fingerprint?.type || parsedOffer.fingerprint?.type;
    transport.dtls.hash = offerMediaDescription.fingerprint?.hash || parsedOffer.fingerprint?.hash;
    transport.ice.ufrag = offerMediaDescription.iceUfrag || parsedOffer.iceUfrag;
    transport.ice.pwd = offerMediaDescription.icePwd || parsedOffer.icePwd;
    transport.ice.candidates = [];

    // Aggregate SSRCs across all audio and video m-lines. The SFU ingest endpoint has a
    // single audio ssrc list and a single video stream list, so every m-line appends to them.
    if (endpointDescription.audio) {
      endpointDescription.audio.ssrcs = [];
    }
    // Video streams are keyed by msid stream id across all video m-lines
    const streamsMap = new Map<string, SmbVideoStream>();

    for (let media of parsedOffer.media) {
      if (media.type !== 'audio' && media.type !== 'video') {
        continue;
      }
      if (!media.ssrcs) {
        console.log(`Skipping ${media.type} m-line (mid ${media.mid}) without a=ssrc lines`);
        continue;
      }

      if (media.type === 'audio') {
        if (!endpointDescription.audio) {
          continue;
        }
        media.ssrcs.filter(ssrc => ssrc.attribute === 'msid')
          .forEach(ssrc => endpointDescription.audio.ssrcs.push(parseInt(`${ssrc.id}`)));

      } else if (media.type === 'video') {
        if (!endpointDescription.video) {
          continue;
        }
        media.ssrcs
          .filter(ssrc => ssrc.attribute === 'msid' && ssrc.value)
          .forEach(ssrc => {
            let mediaStreamId = ssrc.value.split(' ')[0];

            let smbVideoStream = streamsMap.get(mediaStreamId);
            if (!smbVideoStream) {
              smbVideoStream = {
                sources: [],
                id: mediaStreamId,
                content: 'video'
              };
              streamsMap.set(mediaStreamId, smbVideoStream);
            }

            let feedbackGroup = media.ssrcGroups && media.ssrcGroups
              .filter(element => element.semantics === 'FID')
              .filter(element => element.ssrcs.indexOf(`${ssrc.id}`) !== -1)
              .pop();

            if (feedbackGroup) {
              let ssrcsSplit = feedbackGroup.ssrcs.split(' ');

              if (`${ssrc.id}` === ssrcsSplit[0]) {
                smbVideoStream.sources = [{
                  main: parseInt(ssrcsSplit[0]),
                  feedback: parseInt(ssrcsSplit[1])
                }];
              }

            } else {
              smbVideoStream.sources = [{
                main: parseInt(`${ssrc.id}`)
              }];
            }
          });
      }
    }

    if (endpointDescription.video) {
      endpointDescription.video.streams = [];
      streamsMap.forEach((value) => endpointDescription.video.streams.push(value));
    }

    // Add information from the negotiated answer to the SFU endpoint description
    const parsedAnswer = parse(this.answer);

    let firstAudioPayloadType: number | undefined = undefined;
    for (let media of parsedAnswer.media) {
      if (media.type === 'audio') {
        if (firstAudioPayloadType === undefined) {
          firstAudioPayloadType = media.rtp[0].payload;
        } else if (media.rtp[0].payload !== firstAudioPayloadType) {
          console.warn(`Audio m-lines negotiated different Opus payload types (${firstAudioPayloadType} and ${media.rtp[0].payload}), ` +
            `the SFU ingest endpoint supports a single audio payload type, using ${media.rtp[0].payload}`);
        }
        endpointDescription.audio["payload-type"].id = media.rtp[0].payload;
        endpointDescription.audio["rtp-hdrexts"] = [];
        media.ext && media.ext.forEach(ext => endpointDescription.audio["rtp-hdrexts"].push({ id: ext.value, uri: ext.uri }));

      } else if (media.type === 'video') {
        endpointDescription.video["payload-types"][0].id = media.rtp[0].payload;
        if (media.rtp[1]) {
          endpointDescription.video["payload-types"][1].id = media.rtp[1].payload;
          endpointDescription.video["payload-types"][1].parameters = { 'apt': media.rtp[0].payload.toString() };
        }
        endpointDescription.video["rtp-hdrexts"] = [];
        media.ext && media.ext.forEach(ext => endpointDescription.video["rtp-hdrexts"].push({ id: ext.value, uri: ext.uri }));

        endpointDescription.video["payload-types"].forEach(payloadType => {
          const rtcpFbs = media.rtcpFb.filter(element => element.payload === payloadType.id);
          payloadType["rtcp-fbs"] = rtcpFbs.map(rtcpFb => {
            return {
              type: rtcpFb.type,
              subtype: rtcpFb.subtype
            };
          });
        });
      }
    }

    this.extractMediaStreams(parsedOffer);

    console.log(`Configuring origin ingest with\n${JSON.stringify(endpointDescription)}`);
    await this.smbProtocol.configureEndpoint(this.smbOriginUrl, this.sfuOriginResourceId, 'ingest', endpointDescription);

    for (let egressResource of this.egressResources) {
      if (egressResource.broadcasterClientSfuPair.sfuUrl == this.smbOriginUrl) {
        console.log('Will use origin SFU as edge SFU');
        egressResource.sfuResourceId = await this.setupOriginAsEdge(parsedOffer);
      } else {
        egressResource.sfuResourceId = await this.setupEdgeSfu(egressResource.broadcasterClientSfuPair.sfuUrl, parsedOffer);
      }
    }
    console.log(`egressResources ${JSON.stringify(this.egressResources)}`);
  }

  // Extract media stream information from the WHIP client offer
  private extractMediaStreams(parsedOffer: SessionDescription) {
    let audioMediaStreams = new Map<string, MediaStreamsInfoSsrc>();
    let videoMediaStreams = new Map<string, MediaStreamsInfoSsrc>();

    for (let media of parsedOffer.media) {
      if (media.type !== 'audio' && media.type !== 'video') {
        continue;
      }
      if (media.type === 'video') {
        if (!media.rtp.some(rtp => rtp.codec === 'VP8')) {
          this.mediaStreams.video.codec = 'H264';
        }
      }

      let mediaStreams = media.type === 'audio' ? audioMediaStreams : videoMediaStreams;
      if (!media.ssrcs) continue;
      media.ssrcs.forEach(ssrc => {
        const ssrcString = ssrc.id.toString();

        let resourceSsrc = mediaStreams.has(ssrcString) ?
          mediaStreams.get(ssrcString) : <MediaStreamsInfoSsrc>{ ssrc: ssrcString };

        switch (ssrc.attribute) {
          case 'cname':
            resourceSsrc.cname = ssrc.value;
            break;
          case 'msid':
            [resourceSsrc.mslabel, resourceSsrc.label] = ssrc.value.split(' ');
            break;
        }

        mediaStreams.set(ssrcString, resourceSsrc);
      });

      this.mediaStreams.video.ssrcGroups = media.ssrcGroups && media.ssrcGroups.map(ssrcGroup => {
        return {
          semantics: ssrcGroup.semantics,
          ssrcs: ssrcGroup.ssrcs.split(' ')
        };
      });
    }

    audioMediaStreams.forEach(value => this.mediaStreams.audio.ssrcs.push(value));
    videoMediaStreams.forEach(value => this.mediaStreams.video.ssrcs.push(value));
  }

  sdpAnswer(): Promise<string> {
    if (!this.answer) {
      return Promise.reject();
    }

    return Promise.resolve(this.answer);
  }

  assignBroadcasterClients(broadcasterClientSfuPairs: BroadcasterClientSfuPair[]) {
    console.log(`assignBroadcasterClients ${JSON.stringify(broadcasterClientSfuPairs)}`);
    this.egressResources = broadcasterClientSfuPairs.map((element) => {
      return {
        broadcasterClientSfuPair: element,
        sfuResourceId: undefined
      }
    });
  }

  setOriginSfuUrl(url: string) {
    this.smbOriginUrl = url;
  }

  getIceServers(): WhipResourceIceServer[] {
    return [];
  }

  getId(): string {
    return this.resourceId;
  }

  getETag(): string | undefined {
    return this.eTag;
  }

  getType(): string {
    return "sfu-broadcaster";
  }

  patch(body: string, eTag?: string): Promise<number> {
    return Promise.resolve(405);
  }

  getMediaStreams(): MediaStreamsInfo {
    return this.mediaStreams;
  }

  async destroy() {
    if (this.channelHealthTimeout) {
      clearTimeout(this.channelHealthTimeout);
      this.channelHealthTimeout = undefined;
    }
    try {
      const endpoints: SmbEndpoint[] = await this.smbProtocol.getEndpoints(this.smbOriginUrl, this.sfuOriginResourceId);
      for (const endpoint of endpoints) {
        try { await this.smbProtocol.deleteEndpoint(this.smbOriginUrl, this.sfuOriginResourceId, endpoint.id); } catch (_) { /* best effort */ }
      }
    } catch (e) {
      console.log(`Could not fetch SFU endpoints during destroy (already cleaned up?): ${e}`);
    }
    for (const element of this.egressResources) {
      try { await element.broadcasterClientSfuPair.client.removeChannel(this.channelId); } catch (_) { /* best effort */ }
    }
  }
}
