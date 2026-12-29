export class WHIPProtocol {

    sendOffer(url: string, authKey: string | undefined, sdp: string): Promise<Response> {
        const headers = {
            "Content-Type": "application/sdp",
        };

        if (authKey) {
            headers['Authorization'] = `Bearer ${authKey}`;
        }

        return fetch(url, {
            method: "POST",
            headers,
            body: sdp
        });
    }

    getConfiguration(url: string, authKey: string | undefined): Promise<Response> {
        const headers = {};

        if (authKey) {
            headers['Authorization'] = `Bearer ${authKey}`;
        }

        return fetch(url, {
            method: "OPTIONS",
            headers
        });
    }

    delete(url: string, authKey: string | undefined): Promise<Response> {
        const headers = {};

        if (authKey) {
            headers['Authorization'] = `Bearer ${authKey}`;
        }

        return fetch(url, {
            method: "DELETE",
            headers
        });
    }

    /**
     * Send a Trickle ICE SDP fragment to the WHIP session URL.
     *
     * Per RFC 9725 section 4.3.1 (example in Figure 3), the entity-tag received in the
     * ETag header of the "201 Created" response is sent back in an If-Match request
     * header, verbatim (including the surrounding quotes). If no entity-tag is known,
     * the request is sent without If-Match and the WHIP session is expected to answer
     * "428 Precondition Required".
     */
    updateIce(url: string, eTag: string | null | undefined, sdp: string, authKey: string | undefined): Promise<Response> {
        const headers = {
            "Content-Type": "application/trickle-ice-sdpfrag",
        };

        if (eTag) {
            headers['If-Match'] = eTag;
        }

        if (authKey) {
            headers['Authorization'] = `Bearer ${authKey}`;
        }

        return fetch(url, {
            method: "PATCH",
            headers,
            body: sdp
        });
    }

}
