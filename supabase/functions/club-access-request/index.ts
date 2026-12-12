import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.118.0";

const allowedOrigin = "https://club.wegeundziele.de";
const corsHeaders = {
  "Access-Control-Allow-Origin": allowedOrigin,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...corsHeaders, "Content-Type":"application/json", "Cache-Control":"no-store" },
});

const encodeToken = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
  .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function sendMail(apiKey: string, from: string, to: string, subject: string, html: string) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type":"application/json" },
    body: JSON.stringify({ from, to:[to], subject, html }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof result?.message === "string" ? result.message : "resend_failed");
  return typeof result?.id === "string" ? result.id : null;
}

Deno.serve(async request => {
  const origin = request.headers.get("origin");
  if (origin && origin !== allowedOrigin) return respond({ error:"Origin nicht erlaubt." }, 403);
  if (request.method === "OPTIONS") return new Response(null, { status:204, headers:corsHeaders });
  if (request.method !== "POST") return respond({ error:"Methode nicht erlaubt." }, 405);

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const resendKey = Deno.env.get("RESEND_API_KEY");
  const adminEmail = Deno.env.get("CLUB_ADMIN_NOTIFICATION_EMAIL");
  const sender = Deno.env.get("CLUB_EMAIL_FROM") || "Campions Club <support@wegeundziele.de>";
  if (!url || !serviceKey || !resendKey || !adminEmail) return respond({ error:"Serverkonfiguration unvollständig." }, 500);
  const admin = createClient(url, serviceKey, { auth:{ persistSession:false, autoRefreshToken:false } });

  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return respond({ error:"Ungültige Anfrage." }, 400); }

  if (body.action === "password_recovery") {
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
      return respond({ ok:true });
    }
    const emailHash = await sha256(email);
    const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data: recent } = await admin.from("club_password_recovery_attempts").select("id")
      .eq("email_hash", emailHash).gte("created_at", cutoff).limit(1).maybeSingle();
    if (recent) return respond({ ok:true });
    const { data: attempt } = await admin.from("club_password_recovery_attempts")
      .insert({ email_hash:emailHash, status:"pending" }).select("id").single();
    if (!attempt) return respond({ error:"Anfrage konnte nicht verarbeitet werden." }, 500);
    const { data: link, error: linkError } = await admin.auth.admin.generateLink({
      type:"recovery", email, options:{ redirectTo:"https://club.wegeundziele.de/passwort/" },
    });
    if (linkError || !link.properties?.hashed_token) {
      await admin.from("club_password_recovery_attempts").update({ status:"ignored" }).eq("id", attempt.id);
      return respond({ ok:true });
    }
    try {
      const recoveryLink = `https://club.wegeundziele.de/passwort/?token_hash=${encodeURIComponent(link.properties.hashed_token)}`;
      const messageId = await sendMail(resendKey, sender, email, "Passwort für den Campions Club zurücksetzen", `
        <p>Sie haben eine Passwortänderung für den Campions Club angefordert.</p>
        <p><a href="${recoveryLink}">Neues Passwort festlegen</a></p>
        <p>Der Link ist 24 Stunden gültig und wird erst verwendet, wenn Sie die Passwortänderung auf der Club-Seite persönlich öffnen.</p>`);
      await admin.from("club_password_recovery_attempts").update({ status:"sent", provider_message_id:messageId, sent_at:new Date().toISOString() }).eq("id", attempt.id);
    } catch (error) {
      await admin.from("club_password_recovery_attempts").update({ status:"failed", error_code:error instanceof Error ? error.message.slice(0, 200) : "resend_failed" }).eq("id", attempt.id);
      return respond({ error:"E-Mail konnte nicht versendet werden." }, 502);
    }
    return respond({ ok:true });
  }

  if (body.action === "create") {
    const name = typeof body.circle_member_name === "string" ? body.circle_member_name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (name.length < 2 || name.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320 || message.length > 2000) {
      return respond({ error:"Bitte prüfen Sie Ihre Angaben." }, 400);
    }

    const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data: recent } = await admin.from("club_access_requests").select("id")
      .eq("email", email).gte("created_at", cutoff).limit(1).maybeSingle();
    if (recent) return respond({ ok:true });

    const { data: accessRequest, error: insertError } = await admin.from("club_access_requests").insert({
      circle_member_name:name,
      email,
      message:message || null,
      status:"email_verification_pending",
    }).select("id").single();
    if (insertError || !accessRequest) return respond({ error:"Anfrage konnte nicht gespeichert werden." }, 500);

    const token = encodeToken(crypto.getRandomValues(new Uint8Array(32)));
    const tokenHash = await sha256(token);
    const configuredHours = Number(Deno.env.get("CLUB_REQUEST_TOKEN_HOURS") || "48");
    const hours = Number.isFinite(configuredHours) ? Math.min(168, Math.max(1, configuredHours)) : 48;
    const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
    const { error: tokenError } = await admin.from("club_access_verification_tokens").insert({
      request_id:accessRequest.id,
      token_hash:tokenHash,
      expires_at:expiresAt,
    });
    if (tokenError) return respond({ error:"Bestätigung konnte nicht vorbereitet werden." }, 500);

    let delivery: Record<string, unknown> = { request_id:accessRequest.id, kind:"verification", status:"pending", attempt:1, provider:"resend" };
    try {
      const link = `https://club.wegeundziele.de/zugang/?token=${encodeURIComponent(token)}`;
      const messageId = await sendMail(resendKey, sender, email, "Zugangsanfrage bestätigen", `
        <p>Hallo ${name.replace(/[<>&\"]/g, "")},</p>
        <p>bitte bestätigen Sie Ihre Zugangsanfrage für den Campions Club.</p>
        <p><a href="${link}">Zugangsanfrage bestätigen</a></p>
        <p>Der Link öffnet zunächst eine Bestätigungsseite und wird erst durch Ihre Schaltfläche verwendet.</p>`);
      delivery = { ...delivery, status:"sent", provider_message_id:messageId, sent_at:new Date().toISOString() };
    } catch (error) {
      delivery = { ...delivery, status:"failed", error_code:error instanceof Error ? error.message.slice(0, 200) : "resend_failed" };
    }
    await admin.from("club_access_deliveries").insert(delivery);
    if (delivery.status !== "sent") return respond({ error:"Bestätigungs-E-Mail konnte nicht versendet werden." }, 502);
    return respond({ ok:true });
  }

  if (body.action === "verify") {
    const token = typeof body.token === "string" ? body.token : "";
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) return respond({ verified:false }, 400);
    const tokenHash = await sha256(token);
    const { data: tokenRecord } = await admin.from("club_access_verification_tokens")
      .select("request_id").eq("token_hash", tokenHash).is("consumed_at", null).gt("expires_at", new Date().toISOString()).maybeSingle();
    if (!tokenRecord) return respond({ verified:false }, 400);
    const { data: accessRequest } = await admin.from("club_access_requests")
      .select("id,circle_member_name,email,message").eq("id", tokenRecord.request_id).maybeSingle();
    if (!accessRequest) return respond({ verified:false }, 400);
    const safeName = String(accessRequest.circle_member_name).replace(/[<>&\"]/g, "");
    const safeEmail = String(accessRequest.email).replace(/[<>&\"]/g, "");
    const safeMessage = String(accessRequest.message || "").replace(/[<>&\"]/g, "");
    try {
      await sendMail(resendKey, sender, adminEmail, "Neue Campions-Club-Zugangsanfrage", `
        <p>Eine bestätigte Zugangsanfrage liegt vor.</p>
        <p><b>Mitgliedername:</b> ${safeName}<br><b>E-Mail:</b> ${safeEmail}</p>
        ${safeMessage ? `<p><b>Nachricht:</b><br>${safeMessage}</p>` : ""}
        <p>Die Freigabe erfolgt ausschließlich persönlich in der Club-Verwaltung.</p>`);
    } catch {
      return respond({ error:"Administratorbenachrichtigung konnte nicht versendet werden." }, 502);
    }
    const { data: verified, error } = await admin.rpc("verify_club_access_request", { requested_token_hash:tokenHash });
    if (error || verified !== true) return respond({ verified:false }, 400);
    return respond({ verified:true });
  }

  return respond({ error:"Ungültige Anfrage." }, 400);
});
