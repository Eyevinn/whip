
export interface MediaStreamsInfoSsrc {
  ssrc: string;
  cname?: string;
  mslabel?: string;
  label?: string;
}

export interface MediaStreamsInfoSsrcGroup {
  semantics: string;
  ssrcs: string[];
}

export interface MediaStreamsInfo {
  audio: {
    ssrcs: MediaStreamsInfoSsrc[];
    /**
     * The publisher's Opus fmtp config string from the WHIP offer, unchanged,
     * e.g. `minptime=10;sprop-stereo=1;stereo=1;useinbandfec=1`.
     * Unset when the offer has no Opus payload or no fmtp for it.
     */
    fmtp?: string;
  },
  video: {
    ssrcs: MediaStreamsInfoSsrc[];
    ssrcGroups: MediaStreamsInfoSsrcGroup[];
    codec?: string;
  }
}
