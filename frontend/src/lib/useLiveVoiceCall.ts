"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getAdkBaseUrl } from "@/lib/adkUrl";

interface LiveTranscript {
  speaker: string;
  text: string;
  language?: string;
}

interface LiveTranscriptMessage extends LiveTranscript {
  type: "transcript";
}

interface LiveControlMessage {
  type: "auto_off" | "error" | "standby" | "resumed" | "approval_update" | "warning" | "pong" | "household_switched" | "interrupted";
  reason?: string;
  message?: string;
  householdId?: string;
  approval?: { proposedDish?: string };
}

type LiveMessage = LiveTranscriptMessage | LiveControlMessage;
interface WakeLockSentinelLike {
  release(): Promise<void>;
  addEventListener(type: "release", listener: () => void): void;
}

function resampleToPcm16(samples: Float32Array, inputSampleRate: number): ArrayBuffer {
  const outputLength = Math.floor(samples.length * 16000 / inputSampleRate);
  const output = new ArrayBuffer(outputLength * 2);
  const view = new DataView(output);
  const ratio = inputSampleRate / 16000;

  for (let index = 0; index < outputLength; index += 1) {
    const start = index * ratio;
    const end = (index + 1) * ratio;
    let weightedSample = 0;
    let coveredFrames = 0;
    for (let frame = Math.floor(start); frame < Math.ceil(end) && frame < samples.length; frame += 1) {
      const weight = Math.min(end, frame + 1) - Math.max(start, frame);
      weightedSample += samples[frame] * weight;
      coveredFrames += weight;
    }
    const sample = coveredFrames
      ? Math.max(-1, Math.min(1, weightedSample / coveredFrames))
      : 0;
    view.setInt16(index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }

  return output;
}

export function useLiveVoiceCall(
  adkBaseUrl: string,
  householdId: string,
  getAuthToken: () => Promise<string>,
  onTranscript?: (message: LiveTranscript) => void,
  onHouseholdSwitched?: (householdId: string) => void,
) {
  const [isLiveConnected, setIsLiveConnected] = useState(false);
  const [isLiveConnecting, setIsLiveConnecting] = useState(false);
  const [isLiveStandby, setIsLiveStandby] = useState(false);
  const [liveStatusNote, setLiveStatusNote] = useState("");
  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const mutedGainRef = useRef<GainNode | null>(null);
  const activeAudioSourcesRef = useRef(new Set<AudioBufferSourceNode>());
  const nextPlayTimeRef = useRef(0);
  const onTranscriptRef = useRef(onTranscript);
  const onHouseholdSwitchedRef = useRef(onHouseholdSwitched);
  const previousHouseholdIdRef = useRef(householdId);
  const manualStopRef = useRef(false);
  const reconnectTimerRef = useRef<number | null>(null);
  const heartbeatTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const openSocketRef = useRef<(() => Promise<void>) | null>(null);
  const isStandbyRef = useRef(false);

  useEffect(() => {
    onTranscriptRef.current = onTranscript;
  }, [onTranscript]);

  useEffect(() => {
    onHouseholdSwitchedRef.current = onHouseholdSwitched;
  }, [onHouseholdSwitched]);

  const requestWakeLock = useCallback(async () => {
    if (wakeLockRef.current || !("wakeLock" in navigator)) return;
    try {
      const wakeLockApi = (navigator as Navigator & {
        wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> };
      }).wakeLock;
      if (!wakeLockApi) return;
      const sentinel = await wakeLockApi.request("screen");
      wakeLockRef.current = sentinel;
      sentinel.addEventListener("release", () => {
        if (wakeLockRef.current === sentinel) wakeLockRef.current = null;
      });
    } catch (error) {
      console.warn("Could not keep the kitchen screen awake:", error);
    }
  }, []);

  const stopLiveCall = useCallback((reason?: string, statusNote?: string) => {
    manualStopRef.current = true;
    const socket = wsRef.current;
    wsRef.current = null;
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (heartbeatTimerRef.current !== null) {
      window.clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
    openSocketRef.current = null;
    if (socket?.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: "end_call", ...(reason ? { reason } : {}) }));
      } catch (error) {
        console.error("Could not send live call end signal:", error);
      }
    }
    if (socket && socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING) {
      try {
        socket.close();
      } catch (error) {
        console.error("Could not close the live voice socket:", error);
      }
    }

    processorRef.current?.disconnect();
    sourceRef.current?.disconnect();
    mutedGainRef.current?.disconnect();
    processorRef.current = null;
    sourceRef.current = null;
    mutedGainRef.current = null;

    activeAudioSourcesRef.current.forEach((source) => {
      try {
        source.stop();
      } catch (error) {
        console.error("Could not stop queued live audio:", error);
      }
    });
    activeAudioSourcesRef.current.clear();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;

    const audioContext = audioCtxRef.current;
    audioCtxRef.current = null;
    if (audioContext && audioContext.state !== "closed") {
      void audioContext.close().catch((error: unknown) => {
        console.error("Could not close the live audio context:", error);
      });
    }
    const wakeLock = wakeLockRef.current;
    wakeLockRef.current = null;
    if (wakeLock) {
      void wakeLock.release().catch((error: unknown) => {
        console.warn("Could not release the screen wake lock:", error);
      });
    }

    reconnectAttemptRef.current = 0;
    isStandbyRef.current = false;
    setIsLiveConnected(false);
    setIsLiveConnecting(false);
    setIsLiveStandby(false);
    if (reason === "60s_silence") {
      setLiveStatusNote("Call ended automatically after 1 minute of silence.");
    } else if (reason === "connection_error") {
      setLiveStatusNote(statusNote || "Live voice could not connect. Check microphone access and the backend, then try again.");
    } else {
      setLiveStatusNote("");
    }
  }, []);

  const startLiveCall = useCallback(async () => {
    if (isLiveConnected || isLiveConnecting) return;
    manualStopRef.current = false;
    setIsLiveConnecting(true);
    setLiveStatusNote("Connecting to live voice…");

    try {
      if (!householdId) {
        throw new Error("Join or select a household before starting a voice call");
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
        throw new Error("Live audio is not supported in this browser");
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      streamRef.current = stream;

      const backendUrl = getAdkBaseUrl(adkBaseUrl);
      const socketUrl = new URL(`/ws/live-call/${encodeURIComponent(householdId)}`, backendUrl);
      socketUrl.protocol = socketUrl.protocol === "https:" ? "wss:" : "ws:";
      const audioContext = new AudioContext();
      await audioContext.resume();
      audioCtxRef.current = audioContext;
      nextPlayTimeRef.current = audioContext.currentTime;

      const play24kHzPcmChunk = (arrayBuffer: ArrayBuffer) => {
        const sampleCount = Math.floor(arrayBuffer.byteLength / 2);
        if (sampleCount === 0) return;
        const view = new DataView(arrayBuffer);
        const samples = new Float32Array(sampleCount);
        for (let index = 0; index < sampleCount; index += 1) {
          samples[index] = view.getInt16(index * 2, true) / 32768;
        }

        const audioBuffer = audioContext.createBuffer(1, sampleCount, 24000);
        audioBuffer.copyToChannel(samples, 0);
        const audioSource = audioContext.createBufferSource();
        audioSource.buffer = audioBuffer;
        audioSource.connect(audioContext.destination);
        activeAudioSourcesRef.current.add(audioSource);
        audioSource.onended = () => activeAudioSourcesRef.current.delete(audioSource);

        const startTime = Math.max(audioContext.currentTime, nextPlayTimeRef.current);
        audioSource.start(startTime);
        nextPlayTimeRef.current = startTime + audioBuffer.duration;
      };

      const scheduleReconnect = () => {
        if (manualStopRef.current || reconnectTimerRef.current !== null) return;
        const delays = [500, 1000, 2000, 5000];
        const delay = delays[Math.min(reconnectAttemptRef.current, delays.length - 1)];
        reconnectAttemptRef.current += 1;
        setIsLiveConnected(false);
        setIsLiveConnecting(true);
        setLiveStatusNote("Connection interrupted · reconnecting…");
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          void openSocketRef.current?.().catch((error: unknown) => {
            console.warn("Live voice reconnection failed:", error);
            scheduleReconnect();
          });
        }, delay);
      };

      const openAuthenticatedSocket = async () => {
        if (manualStopRef.current) return;
        const token = await getAuthToken();
        const socket = new WebSocket(socketUrl);
        socket.binaryType = "arraybuffer";
        wsRef.current = socket;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let timeout = 0;
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timeout);
            if (error) {
              if (socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING) {
                socket.close();
              }
              reject(error);
            } else {
              resolve();
            }
          };
          timeout = window.setTimeout(() => {
            finish(new Error("Live voice connection timed out"));
          }, 10000);
          socket.onopen = () => {
            try {
              socket.send(JSON.stringify({ type: "auth", token }));
            } catch (error) {
              finish(error instanceof Error ? error : new Error("Could not authenticate live voice"));
            }
          };
          socket.onmessage = (event: MessageEvent<string>) => {
            if (typeof event.data !== "string") return;
            try {
              const message = JSON.parse(event.data) as { type?: string; message?: string };
              if (message.type === "authenticated") finish();
              else if (message.type === "error") {
                finish(new Error(message.message || "Live voice authentication failed"));
              }
            } catch {
              finish(new Error("Live voice backend returned an invalid authentication response"));
            }
          };
          socket.onerror = () => finish(new Error("Could not connect to the live voice backend"));
          socket.onclose = () => finish(new Error("Live voice backend closed the connection"));
        });

        if (socket.readyState !== WebSocket.OPEN || manualStopRef.current) {
          throw new Error("Live voice backend closed the connection");
        }

        reconnectAttemptRef.current = 0;
        isStandbyRef.current = false;
        setIsLiveConnected(true);
        setIsLiveConnecting(false);
        setIsLiveStandby(false);
        setLiveStatusNote("Live voice active · listening in your language");
        socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
          if (event.data instanceof ArrayBuffer) {
            play24kHzPcmChunk(event.data);
            return;
          }
          try {
            const message = JSON.parse(event.data) as LiveMessage;
            if (message.type === "transcript" && message.text) {
              onTranscriptRef.current?.(message);
            } else if (message.type === "interrupted") {
              activeAudioSourcesRef.current.forEach((audioSource) => {
                try {
                  audioSource.stop();
                } catch (error) {
                  console.error("Could not interrupt queued live audio:", error);
                }
              });
              activeAudioSourcesRef.current.clear();
              nextPlayTimeRef.current = audioContext.currentTime;
            } else if (message.type === "standby") {
              isStandbyRef.current = true;
              setIsLiveStandby(true);
              setLiveStatusNote(
                message.reason === "waiting_for_owner"
                  ? "Waiting for the Owner · listening locally"
                  : "Listening locally · speak anytime to resume",
              );
            } else if (message.type === "resumed") {
              isStandbyRef.current = false;
              setIsLiveStandby(false);
              setLiveStatusNote("Voice assistant listening");
            } else if (message.type === "approval_update") {
              setLiveStatusNote(`Owner replied about ${message.approval?.proposedDish || "the meal"}`);
            } else if (message.type === "household_switched" && message.householdId) {
              previousHouseholdIdRef.current = message.householdId;
              setLiveStatusNote(
                message.householdId === "ALL"
                  ? "Switched to All Houses overview"
                  : "Switched household during live call",
              );
              onHouseholdSwitchedRef.current?.(message.householdId);
            } else if (message.type === "warning") {
              setLiveStatusNote(message.message || "Some live features are temporarily unavailable.");
            } else if (message.type === "auto_off") {
              stopLiveCall(message.reason);
            } else if (message.type === "error") {
              stopLiveCall("connection_error", message.message || "Live voice session failed.");
            }
          } catch (error) {
            console.error("Could not read live voice event:", error);
            setLiveStatusNote("Received an invalid live voice event.");
          }
        };
        socket.onerror = () => {
          if (wsRef.current === socket && !manualStopRef.current) {
            socket.close();
          }
        };
        socket.onclose = () => {
          if (wsRef.current !== socket || manualStopRef.current) return;
          wsRef.current = null;
          scheduleReconnect();
        };
      };

      openSocketRef.current = openAuthenticatedSocket;
      await openAuthenticatedSocket();
      await requestWakeLock();

      let noiseFloor = 0.008;
      let isSpeaking = false;
      let lastVoiceAt = 0;
      let lastInteractionAt = performance.now();
      let lastActivitySignalAt = 0;
      let loudFrameStreak = 0;
      const silenceAutoOffMs = 60000;
      const preRoll: Array<{ pcm: ArrayBuffer; durationMs: number }> = [];
      let preRollDuration = 0;
      const preRollLimitMs = 300;
      const speechHangoverMs = 1500;

      if (heartbeatTimerRef.current !== null) window.clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = window.setInterval(() => {
        const now = performance.now();
        const agentCurrentlyPlaying =
          activeAudioSourcesRef.current.size > 0 ||
          audioContext.currentTime < nextPlayTimeRef.current;
        if (agentCurrentlyPlaying) {
          lastInteractionAt = now;
        } else if (now - lastInteractionAt >= silenceAutoOffMs) {
          stopLiveCall("60s_silence");
          return;
        }
        const socket = wsRef.current;
        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "ping" }));
        }
      }, 1000);

      const source = audioContext.createMediaStreamSource(stream);
      const processor = audioContext.createScriptProcessor(4096, 1, 1);
      const mutedGain = audioContext.createGain();
      mutedGain.gain.value = 0;
      sourceRef.current = source;
      processorRef.current = processor;
      mutedGainRef.current = mutedGain;

      processor.onaudioprocess = (event) => {
        if (audioContext.state === "suspended") {
          void audioContext.resume().catch(() => undefined);
        }
        const input = event.inputBuffer.getChannelData(0);
        let energy = 0;
        for (let index = 0; index < input.length; index += 1) {
          energy += input[index] * input[index];
        }
        const rms = Math.sqrt(energy / input.length);
        const now = performance.now();
        const durationMs = input.length * 1000 / audioContext.sampleRate;
        const pcmChunk = resampleToPcm16(input, audioContext.sampleRate);
        if (pcmChunk.byteLength === 0) return;

        const socket = wsRef.current;
        const agentPlaying =
          activeAudioSourcesRef.current.size > 0 ||
          audioContext.currentTime < nextPlayTimeRef.current;
        const inPostPlaybackEchoWindow =
          !agentPlaying && audioContext.currentTime < nextPlayTimeRef.current + 0.35;
        if (agentPlaying) {
          lastInteractionAt = now;
        } else if (now - lastInteractionAt >= silenceAutoOffMs) {
          stopLiveCall("60s_silence");
          return;
        }
        const clampedFloor = Math.min(0.015, Math.max(0.003, noiseFloor));
        const wakeThreshold = Math.max(0.014, clampedFloor * 2.5);
        const bargeInThreshold = Math.max(0.12, clampedFloor * 8.0);

        if (!agentPlaying && !inPostPlaybackEchoWindow && rms <= wakeThreshold) {
          noiseFloor = Math.min(0.015, Math.max(0.003, noiseFloor * 0.95 + rms * 0.05));
        }

        const frameAboveThreshold =
          agentPlaying || inPostPlaybackEchoWindow
            ? rms > bargeInThreshold
            : rms > wakeThreshold;
        if (frameAboveThreshold) {
          loudFrameStreak += 1;
        } else {
          loudFrameStreak = 0;
        }
        const voiceDetected =
          agentPlaying || inPostPlaybackEchoWindow
            ? loudFrameStreak >= 6
            : loudFrameStreak >= 2;
        if (voiceDetected) {
          lastInteractionAt = now;
        }

        if (isStandbyRef.current) {
          if (!voiceDetected) {
            preRoll.push({ pcm: pcmChunk, durationMs });
            preRollDuration += durationMs;
            while (preRollDuration > preRollLimitMs && preRoll.length > 0) {
              const removed = preRoll.shift();
              if (removed) preRollDuration -= removed.durationMs;
            }
            return;
          }
          isStandbyRef.current = false;
          isSpeaking = true;
          lastVoiceAt = now;
          lastInteractionAt = now;
          lastActivitySignalAt = now;
          if (socket?.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "speech_activity" }));
            for (const buffered of preRoll) socket.send(buffered.pcm);
            socket.send(pcmChunk);
          }
          preRoll.length = 0;
          preRollDuration = 0;
          return;
        }

        if (agentPlaying || inPostPlaybackEchoWindow) {
          isSpeaking = false;
          if (voiceDetected) {
            activeAudioSourcesRef.current.forEach((audioSource) => {
              try {
                audioSource.stop();
              } catch (error) {
                console.error("Could not interrupt queued live audio:", error);
              }
            });
            activeAudioSourcesRef.current.clear();
            nextPlayTimeRef.current = audioContext.currentTime;
          } else {
            if (socket?.readyState === WebSocket.OPEN) {
              socket.send(new ArrayBuffer(pcmChunk.byteLength));
            }
            return;
          }
        }

        if (voiceDetected) {
          const wasSpeaking = isSpeaking;
          isSpeaking = true;
          lastVoiceAt = now;
          if (socket?.readyState === WebSocket.OPEN && now - lastActivitySignalAt >= 500) {
            lastActivitySignalAt = now;
            socket.send(JSON.stringify({ type: "speech_activity" }));
          }
          if (!wasSpeaking && socket?.readyState === WebSocket.OPEN && preRoll.length > 0) {
            for (const buffered of preRoll) socket.send(buffered.pcm);
            preRoll.length = 0;
            preRollDuration = 0;
          }
        } else if (isSpeaking && now - lastVoiceAt >= speechHangoverMs) {
          isSpeaking = false;
        }

        if (!isSpeaking) {
          preRoll.push({ pcm: pcmChunk, durationMs });
          preRollDuration += durationMs;
          while (preRollDuration > preRollLimitMs && preRoll.length > 0) {
            const removed = preRoll.shift();
            if (removed) preRollDuration -= removed.durationMs;
          }
        }

        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(isSpeaking ? pcmChunk : new ArrayBuffer(pcmChunk.byteLength));
        }
      };

      source.connect(processor);
      processor.connect(mutedGain);
      mutedGain.connect(audioContext.destination);
    } catch (error) {
      console.error("Could not start live voice call:", error);
      stopLiveCall(
        "connection_error",
        error instanceof Error && error.message ? error.message : undefined,
      );
    }
  }, [adkBaseUrl, getAuthToken, householdId, isLiveConnected, isLiveConnecting, requestWakeLock, stopLiveCall]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible" && !manualStopRef.current && streamRef.current) {
        void requestWakeLock();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [requestWakeLock]);

  useEffect(() => {
    if (previousHouseholdIdRef.current !== householdId) {
      previousHouseholdIdRef.current = householdId;
      const socket = wsRef.current;
      if (socket?.readyState === WebSocket.OPEN && householdId) {
        try {
          socket.send(JSON.stringify({ type: "switch_household", householdId }));
        } catch (error) {
          console.warn("Could not sync household switch on active live call:", error);
        }
      }
    }
  }, [householdId]);

  useEffect(() => () => stopLiveCall(), [stopLiveCall]);

  return {
    isLiveConnected,
    isLiveConnecting,
    isLiveStandby,
    liveStatusNote,
    startLiveCall,
    stopLiveCall,
  };
}
