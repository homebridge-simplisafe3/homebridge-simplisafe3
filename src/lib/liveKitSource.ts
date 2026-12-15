import WebSocket from 'ws';
import { RTCPeerConnection, RTCRtpCodecParameters } from 'werift';
import {
    SignalRequest,
    SignalResponse,
    SessionDescription,
    TrickleRequest,
    SignalTarget
} from '@livekit/protocol';

import type { JoinResponse } from '@livekit/protocol';
import type { RtpPacket } from 'werift';
import type SS3Camera from '../accessories/camera';
import type SimpliSafe3 from '../simplisafe';
import type { Logger } from '../simplisafe';

type SendSignal = (message: ConstructorParameters<typeof SignalRequest>[0]) => void;

const trackTimeout = 30000; // ms, how long to wait for the camera's video track

// LiveKit subscriber. werift gives the encoded RTP so H.264 can be passed to HomeKit untouched
class LiveKitSource {
    declare ss3Camera: SS3Camera;
    declare simplisafe: SimpliSafe3;
    declare log: Logger;
    declare debug: boolean;
    declare onVideoRtp: ((rtp: RtpPacket) => void) | null;
    declare onAudioRtp: ((rtp: RtpPacket) => void) | null;
    declare onSessionEnded: ((reason: string) => void) | null;
    declare ws: WebSocket | null;
    declare pc: RTCPeerConnection | null;
    declare pingIntervalID: ReturnType<typeof setInterval> | null;
    declare closed: boolean;
    declare streaming: boolean;
    declare private _onFirstVideo?: (() => void) | null;

    constructor(ss3Camera: SS3Camera) {
        this.ss3Camera = ss3Camera;
        this.simplisafe = ss3Camera.simplisafe;
        this.log = ss3Camera.log;
        this.debug = ss3Camera.debug;

        this.onVideoRtp = null;
        this.onAudioRtp = null;
        this.onSessionEnded = null;

        this.ws = null;
        this.pc = null;
        this.pingIntervalID = null;
        this.closed = false;
        this.streaming = false;
    }

    // Fires only when a running session dies on us, not on a deliberate close
    private _sessionEnded(reason: string): void {
        if (this.closed || !this.streaming) return;
        const notify = this.onSessionEnded;
        this.close();
        if (notify) notify(reason);
    }

    // Resolves once the first video RTP packet arrives i.e. media is flowing
    async connect(): Promise<void> {
        try {
            await this.simplisafe.wakeCameras();
        } catch (err) {
            if (this.debug) this.log(`LiveKit: wake request failed, continuing: ${(err as Error).message}`);
        }

        const liveView = await this.simplisafe.getCameraLiveView(this.ss3Camera.id);
        if (this.debug) this.log(`LiveKit: ${this.ss3Camera.name} cameraStatus ${liveView.cameraStatus}`);

        const url = `${liveView.liveKitURL}/rtc?access_token=${liveView.userToken}&auto_subscribe=1&protocol=15&sdk=js&version=2.22.3`;
        this.ws = new WebSocket(url);

        // LiveKit renegotiates repeatedly as tracks appear
        // Serialize offers so werift doesnt throw
        let offerChain: Promise<void> = Promise.resolve();

        return new Promise((resolve, reject) => {
            let settled = false;
            const timeoutID = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    // Battery cameras sleep and may need a wake request first, which is not implemented
                    const features = this.ss3Camera.cameraDetails && this.ss3Camera.cameraDetails.supportedFeatures;
                    const hint = features && features.wired === false ? ' This camera is battery powered, which is not supported yet.' : '';
                    reject(new Error(`Timed out after ${trackTimeout}ms waiting for video from ${this.ss3Camera.name}.${hint}`));
                }
            }, trackTimeout);

            const settle = (err?: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutID);
                if (err) reject(err); else resolve();
            };

            const send: SendSignal = (message) => {
                try {
                    this.ws!.send(new SignalRequest(message).toBinary());
                } catch (err) {
                    if (this.debug) this.log.error('LiveKit: failed to send signal:', (err as Error).message);
                }
            };

            this.ws!.on('error', err => { settle(err); this._sessionEnded(err.message); });
            this.ws!.on('close', () => {
                settle(new Error('LiveKit signalling closed before video started'));
                this._sessionEnded('signalling closed');
            });

            this.ws!.on('message', async data => {
                let response;
                try {
                    response = SignalResponse.fromBinary(new Uint8Array(data as Buffer));
                } catch (err) {
                    return;
                }

                const message = response.message;

                switch (message.case) {
                case 'join':
                    this._handleJoin(message.value, send);
                    break;

                case 'offer': {
                    const sdp = message.value.sdp;
                    offerChain = offerChain
                        .then(async () => {
                            await this.pc!.setRemoteDescription({ type: 'offer', sdp: sdp });
                            const answer = await this.pc!.createAnswer();
                            await this.pc!.setLocalDescription(answer);
                            send({ message: { case: 'answer', value: new SessionDescription({ type: 'answer', sdp: this.pc!.localDescription!.sdp }) } });
                        })
                        .catch(err => {
                            if (this.debug) this.log.error('LiveKit: negotiation failed:', err.message);
                        });
                    break;
                }

                case 'trickle':
                    try {
                        await this.pc!.addIceCandidate(JSON.parse(message.value.candidateInit));
                    } catch (err) {
                        if (this.debug) this.log.error('LiveKit: bad ICE candidate:', (err as Error).message);
                    }
                    break;

                case 'leave':
                    if (this.debug) this.log('LiveKit: server ended the session');
                    settle(new Error('LiveKit server ended the session'));
                    this._sessionEnded('server ended the session');
                    this.close();
                    break;
                }
            });

            this._onFirstVideo = () => settle();
        });
    }

    private _handleJoin(join: JoinResponse, send: SendSignal): void {
        if (this.debug) this.log(`LiveKit: joined room ${join.room && join.room.name}`);

        this.pc = new RTCPeerConnection({
            iceServers: (join.iceServers || []).map(server => ({
                urls: server.urls,
                username: server.username || undefined,
                credential: server.credential || undefined
            })),
            codecs: {
                // Explicitly request H.264
                video: [new RTCRtpCodecParameters({
                    mimeType: 'video/H264',
                    clockRate: 90000,
                    payloadType: 96,
                    rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'goog-remb' }],
                    parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'
                })],
                audio: [new RTCRtpCodecParameters({
                    mimeType: 'audio/opus',
                    clockRate: 48000,
                    channels: 2,
                    payloadType: 111
                })]
            }
        });

        this.pc.connectionStateChange.subscribe(state => {
            if (this.debug) this.log(`LiveKit: connection ${state} for ${this.ss3Camera.name}`);
        });

        this.pc.onIceCandidate.subscribe(candidate => {
            if (!candidate) return;
            send({ message: { case: 'trickle', value: new TrickleRequest({ candidateInit: JSON.stringify(candidate), target: SignalTarget.SUBSCRIBER }) } });
        });

        this.pc.onTrack.subscribe(track => {
            if (this.debug) this.log(`LiveKit: subscribed to ${track.kind} (${track.codec && track.codec.mimeType})`);

            track.onReceiveRtp.subscribe(rtp => {
                if (this.closed) return;

                if (track.kind === 'video') {
                    this.streaming = true;
                    if (this._onFirstVideo) {
                        const notify = this._onFirstVideo;
                        this._onFirstVideo = null;
                        notify();
                    }
                    if (this.onVideoRtp) this.onVideoRtp(rtp);
                } else if (this.onAudioRtp) {
                    this.onAudioRtp(rtp);
                }
            });
        });

        if (join.pingInterval) {
            this.pingIntervalID = setInterval(() => {
                send({ message: { case: 'ping', value: BigInt(Date.now()) } });
            }, join.pingInterval * 1000);
        }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;

        clearInterval(this.pingIntervalID!);
        this.streaming = false;
        this.onVideoRtp = null;
        this.onAudioRtp = null;
        this.onSessionEnded = null;
        this.onSessionEnded = null;

        try {
            if (this.pc) this.pc.close();
        } catch (err) { /* already gone */ }

        try {
            if (this.ws) this.ws.close();
        } catch (err) { /* already gone */ }

        this.pc = null;
        this.ws = null;
    }
}

export default LiveKitSource;
