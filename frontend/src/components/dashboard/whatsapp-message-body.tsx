"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  FileText, Download, Loader2, MapPin, User, Phone, Mail, Play, ImageOff, ExternalLink,
} from "lucide-react";
import { inboxApi } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import type { WaMessage } from "@/lib/whatsapp-conversations";

// ─── Media loader ─────────────────────────────────────────────────────────────
// Media is served by an authenticated endpoint, so it is fetched as a Blob
// (with the JWT) and exposed to <img>/<audio>/<video> through an object URL.

function useMediaUrl(messageId: string, enabled: boolean) {
  const { tokens, organization } = useAuthStore();
  const token = tokens?.access ?? "";
  const orgId = organization?.id ?? "";

  const query = useQuery({
    queryKey: ["wa-media", messageId],
    queryFn: () => inboxApi.getMessageMedia(token, orgId, messageId),
    enabled: enabled && !!token && !!orgId,
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
    retry: 1,
  });

  const url = useMemo(() => (query.data ? URL.createObjectURL(query.data) : null), [query.data]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  return { url, isLoading: query.isFetching && !query.data, error: query.error as Error | null };
}

function MediaError({ error, outbound }: { error: Error | null; outbound: boolean }) {
  return (
    <div className={`flex items-center gap-2 rounded-lg px-3 py-2 text-xs ${outbound ? "bg-black/15 text-white/80" : "bg-slate-900/70 text-slate-400"}`}>
      <ImageOff className="h-4 w-4 flex-shrink-0" />
      <span>{error?.message || "Archivo no disponible"}</span>
    </div>
  );
}

function MediaLoading({ className = "h-40 w-56" }: { className?: string }) {
  return (
    <div className={`flex items-center justify-center rounded-lg bg-black/20 ${className}`}>
      <Loader2 className="h-5 w-5 animate-spin opacity-70" />
    </div>
  );
}

function Caption({ text }: { text?: string }) {
  if (!text) return null;
  return <p className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed">{text}</p>;
}

// ─── Per-type renderers ───────────────────────────────────────────────────────

function ImageBody({ msg, outbound, sticker }: { msg: WaMessage; outbound: boolean; sticker?: boolean }) {
  const { url, isLoading, error } = useMediaUrl(msg.id, true);
  if (isLoading) return <MediaLoading className={sticker ? "h-28 w-28" : "h-40 w-56"} />;
  if (error || !url) return <MediaError error={error} outbound={outbound} />;
  return (
    <>
      <a href={url} target="_blank" rel="noopener noreferrer" title="Abrir en tamaño completo">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={url}
          alt={msg.meta.media?.caption || (sticker ? "Sticker" : "Imagen de WhatsApp")}
          className={sticker ? "h-32 w-32 object-contain" : "max-h-80 w-full max-w-xs rounded-lg object-cover"}
        />
      </a>
      {!sticker && <Caption text={msg.meta.media?.caption} />}
    </>
  );
}

function AudioBody({ msg, outbound }: { msg: WaMessage; outbound: boolean }) {
  const { url, isLoading, error } = useMediaUrl(msg.id, true);
  if (isLoading) return <MediaLoading className="h-12 w-64" />;
  if (error || !url) return <MediaError error={error} outbound={outbound} />;
  return (
    <div className="flex flex-col gap-1">
      {msg.meta.media?.voice && (
        <span className={`text-[11px] ${outbound ? "text-white/70" : "text-slate-400"}`}>Nota de voz</span>
      )}
      <audio controls preload="metadata" src={url} className="h-10 w-64 max-w-full" />
    </div>
  );
}

function VideoBody({ msg, outbound }: { msg: WaMessage; outbound: boolean }) {
  const [load, setLoad] = useState(false);
  const { url, isLoading, error } = useMediaUrl(msg.id, load);
  if (!load) {
    return (
      <>
        <button
          onClick={() => setLoad(true)}
          className="flex h-36 w-56 flex-col items-center justify-center gap-2 rounded-lg bg-black/30 text-white/90 transition-colors hover:bg-black/40"
        >
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-black/50">
            <Play className="h-5 w-5 fill-current" />
          </span>
          <span className="text-xs">Reproducir video</span>
        </button>
        <Caption text={msg.meta.media?.caption} />
      </>
    );
  }
  if (isLoading) return <MediaLoading className="h-36 w-56" />;
  if (error || !url) return <MediaError error={error} outbound={outbound} />;
  return (
    <>
      <video controls autoPlay src={url} className="max-h-80 w-full max-w-xs rounded-lg" />
      <Caption text={msg.meta.media?.caption} />
    </>
  );
}

function DocumentBody({ msg, outbound }: { msg: WaMessage; outbound: boolean }) {
  const [load, setLoad] = useState(false);
  const { url, isLoading, error } = useMediaUrl(msg.id, load);
  const media = msg.meta.media ?? {};
  const filename = media.filename || "Documento";
  const ext = filename.includes(".") ? filename.split(".").pop()!.toUpperCase() : (media.mime_type?.split("/").pop()?.toUpperCase() ?? "");

  // Once fetched after a click, trigger the download automatically
  useEffect(() => {
    if (!load || !url) return;
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
  }, [load, url, filename]);

  return (
    <>
      <div className={`flex w-64 max-w-full items-center gap-3 rounded-lg px-3 py-2.5 ${outbound ? "bg-black/15" : "bg-slate-900/70"}`}>
        <FileText className={`h-8 w-8 flex-shrink-0 ${outbound ? "text-white/90" : "text-orange-400"}`} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{filename}</p>
          {ext && <p className={`text-[11px] ${outbound ? "text-white/70" : "text-slate-400"}`}>{ext}</p>}
        </div>
        <button
          onClick={() => setLoad(true)}
          disabled={isLoading}
          title="Descargar"
          className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full transition-colors ${outbound ? "hover:bg-black/20" : "hover:bg-slate-700"}`}
        >
          {isLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
        </button>
      </div>
      {error && <p className="mt-1 text-xs text-red-300">{error.message}</p>}
      <Caption text={media.caption} />
    </>
  );
}

function ContactsBody({ msg, outbound }: { msg: WaMessage; outbound: boolean }) {
  const contacts = msg.meta.contacts ?? [];
  const sub = outbound ? "text-white/75" : "text-slate-400";
  return (
    <div className="flex flex-col gap-2">
      {contacts.map((c, i) => (
        <div key={i} className={`w-64 max-w-full rounded-lg px-3 py-2.5 ${outbound ? "bg-black/15" : "bg-slate-900/70"}`}>
          <div className="mb-1.5 flex items-center gap-2">
            <span className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full ${outbound ? "bg-white/20" : "bg-slate-700"}`}>
              <User className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">{c.name}</p>
              {c.org && <p className={`truncate text-[11px] ${sub}`}>{c.org}</p>}
            </div>
          </div>
          <ul className="space-y-1 text-xs">
            {c.phones.map((ph, j) => (
              <li key={j} className="flex items-center gap-1.5">
                <Phone className={`h-3 w-3 flex-shrink-0 ${sub}`} />
                <a href={`tel:${ph.phone || "+" + ph.wa_id}`} className="truncate hover:underline">
                  {ph.phone || "+" + ph.wa_id}
                </a>
                {ph.type && <span className={`text-[10px] uppercase ${sub}`}>{ph.type}</span>}
              </li>
            ))}
            {c.emails.map((em, j) => (
              <li key={`e${j}`} className="flex items-center gap-1.5">
                <Mail className={`h-3 w-3 flex-shrink-0 ${sub}`} />
                <a href={`mailto:${em}`} className="truncate hover:underline">{em}</a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function LocationBody({ msg, outbound }: { msg: WaMessage; outbound: boolean }) {
  const loc = msg.meta.location ?? {};
  const hasCoords = loc.latitude != null && loc.longitude != null;
  const mapsUrl = hasCoords ? `https://www.google.com/maps?q=${loc.latitude},${loc.longitude}` : loc.url || "";
  return (
    <a
      href={mapsUrl || undefined}
      target="_blank"
      rel="noopener noreferrer"
      className={`flex w-64 max-w-full items-start gap-3 rounded-lg px-3 py-2.5 transition-colors ${outbound ? "bg-black/15 hover:bg-black/25" : "bg-slate-900/70 hover:bg-slate-900"}`}
    >
      <MapPin className={`mt-0.5 h-6 w-6 flex-shrink-0 ${outbound ? "text-white" : "text-red-400"}`} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{loc.name || "Ubicación compartida"}</p>
        {loc.address && <p className={`text-xs ${outbound ? "text-white/75" : "text-slate-400"}`}>{loc.address}</p>}
        {hasCoords && (
          <p className={`mt-1 flex items-center gap-1 text-[11px] ${outbound ? "text-white/70" : "text-sky-400"}`}>
            Ver en Google Maps <ExternalLink className="h-3 w-3" />
          </p>
        )}
      </div>
    </a>
  );
}

// ─── Public component ─────────────────────────────────────────────────────────

const LEGACY_PLACEHOLDER = /^\[(Imagen|Audio|Video|Documento|Sticker)[^\]]*\]$/;

/** Renders the content of a WhatsApp chat bubble according to its message type. */
export function WhatsAppMessageBody({ msg }: { msg: WaMessage }) {
  const outbound = msg.direction === "outbound";
  const hasMedia = !!(msg.meta.media?.id || msg.meta.media?.stored_path);

  switch (msg.msg_type) {
    case "image":
      if (hasMedia) return <ImageBody msg={msg} outbound={outbound} />;
      break;
    case "sticker":
      if (hasMedia) return <ImageBody msg={msg} outbound={outbound} sticker />;
      break;
    case "audio":
      if (hasMedia) return <AudioBody msg={msg} outbound={outbound} />;
      break;
    case "video":
      if (hasMedia) return <VideoBody msg={msg} outbound={outbound} />;
      break;
    case "document":
      if (hasMedia) return <DocumentBody msg={msg} outbound={outbound} />;
      break;
    case "contacts":
      if (msg.meta.contacts?.length) return <ContactsBody msg={msg} outbound={outbound} />;
      break;
    case "location":
      if (msg.meta.location) return <LocationBody msg={msg} outbound={outbound} />;
      break;
    case "reaction":
      return (
        <p className="text-sm">
          <span className="mr-1 text-xl leading-none">{msg.meta.reaction?.emoji || "∅"}</span>
          <span className={outbound ? "text-white/80" : "text-slate-400"}>
            {msg.meta.reaction?.emoji ? "reaccionó a un mensaje" : "quitó una reacción"}
          </span>
        </p>
      );
  }

  // Messages received before media support only have a placeholder text
  if (LEGACY_PLACEHOLDER.test(msg.body?.trim() ?? "")) {
    return (
      <p className={`text-sm italic ${outbound ? "text-white/80" : "text-slate-400"}`}>
        {msg.body} · archivo no disponible (recibido antes de activar adjuntos)
      </p>
    );
  }

  return (
    <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
      {msg.body || "(sin contenido)"}
    </p>
  );
}
