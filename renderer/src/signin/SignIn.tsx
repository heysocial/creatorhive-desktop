import { useEffect, useState, type FormEvent } from "react";
import { ch, type SessionUser } from "../lib/bridge";

const MESSAGES: Record<string, string> = {
  credentials: "That email and password don't match. Check them and try again.",
  too_many_attempts: "Too many attempts. Try again in a few minutes or reset your password.",
  // The Weekend Starter's temporary password ran out (creatorhive-app docs/weekend-signup.md).
  temp_password_expired: "Your temporary password has expired. Click “Forgot password?” and we’ll email you a link to choose your own.",
  offline: "Can't reach CreatorHive. Check your internet connection and try again.",
  missing: "Enter your email and password.",
  // Same words as the website and phones (Simon, Dec 9 2026); "Learn how to join" is a link.
  "no-account": "We couldn't find a CreatorHive account with that email. If you're already a member, sign in with the email you joined with. New here?",
  failed: "Google sign-in didn't finish. Try again.",
  timeout: "Google sign-in took too long. Try again.",
};

const JOIN_URL = "https://joincreatorhive.com";

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden>
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

/** Asks for a reset email (POST /api/auth/forgot-password); the link in it opens the website's reset page. */
function ForgotPassword({ initialEmail, onBack }: { initialEmail: string; onBack: () => void }) {
  const [email, setEmail] = useState(initialEmail);
  const [state, setState] = useState<"idle" | "busy" | "sent" | "error">("idle");
  return (
    <form className="signin-form" onSubmit={async (event) => {
      event.preventDefault();
      if (!email.trim() || state === "busy") return;
      setState("busy");
      setState((await ch.auth.forgotPassword(email.trim())).ok ? "sent" : "error");
    }}>
      {state === "sent" ? (
        <div className="signin-note" role="status">If an account exists for {email.trim()}, reset instructions are on the way. Check your email, then come back to sign in.</div>
      ) : (
        <>
          <p className="signin-sub">Type your email and we'll send you a link to choose a new password.</p>
          <label htmlFor="reset-email">Email</label>
          <input id="reset-email" className="field" type="email" autoComplete="username" autoFocus value={email} onChange={(event) => setEmail(event.target.value)} />
          {state === "error" ? <div className="signin-error" role="alert">Couldn't send the email. Check your connection and try again.</div> : null}
          <button type="submit" className="btn honey lg" style={{ marginTop: 10 }} disabled={state === "busy" || !email.trim()}>{state === "busy" ? "Sending…" : "Send reset link"}</button>
        </>
      )}
      <button type="button" className="btn lg" style={{ marginTop: 6 }} onClick={onBack}>Back to sign in</button>
    </form>
  );
}

/**
 * "Have an invite?": the invite opens the app from the website, so this says
 * where to click (the Mac button in the invite email, then "Open your invite").
 */
function InviteHelp({ onBack }: { onBack: () => void }) {
  return (
    <div className="signin-form">
      <div className="signin-note plain">
        <b>Open your invite email on this Mac</b> and click <b>“Download the Mac app and set up”</b>.
        On the page that opens, click <b>“Open your invite”</b>. CreatorHive opens on setup, with your email filled in.
      </div>
      <p className="signin-sub">Already clicked it? Go back to that page in your browser and click “Open your invite” again.</p>
      <button type="button" className="btn lg" style={{ marginTop: 6 }} onClick={onBack}>Back to sign in</button>
    </div>
  );
}

export function SignIn({ onSignedIn, initialEmail = "" }: { onSignedIn: (user: SessionUser) => void; initialEmail?: string }) {
  const [email, setEmail] = useState(initialEmail);
  const [inviteHelp, setInviteHelp] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Hidden until the server offers it, so the app can ship before the website does.
  const [forgot, setForgot] = useState(false);
  const [googleOffered, setGoogleOffered] = useState(false);
  const [googleWaiting, setGoogleWaiting] = useState(false);

  useEffect(() => {
    let live = true;
    void ch.auth.googleAvailable().then((offered) => live && setGoogleOffered(offered));
    return () => { live = false; };
  }, []);

  async function continueWithGoogle() {
    setGoogleWaiting(true);
    setError(null);
    const result = await ch.auth.google();
    setGoogleWaiting(false);
    if (result.ok && result.user) onSignedIn(result.user);
    else if (result.error !== "cancelled") setError(MESSAGES[result.error ?? ""] ?? MESSAGES.failed);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await ch.auth.signIn(email, password);
    setBusy(false);
    if (result.ok && result.user) onSignedIn(result.user);
    else setError(MESSAGES[result.error ?? ""] ?? MESSAGES.credentials);
  }

  return (
    <div className="signin">
      <div className="signin-card">
        <div className="mark"><img src="./ch-logo.svg" alt="" /></div>
        <h1>Welcome to CreatorHive</h1>
        <p>Sign in to your community, Hub and messages.</p>

        {inviteHelp ? <InviteHelp onBack={() => setInviteHelp(false)} /> : forgot ? <ForgotPassword initialEmail={email} onBack={() => setForgot(false)} /> : (
        <form className="signin-form" onSubmit={submit}>
          {googleOffered ? (
            <>
              {googleWaiting ? (
                <div className="google-waiting" role="status">
                  <span>Finish signing in with Google in your browser…</span>
                  <button type="button" onClick={() => ch.auth.cancelGoogle()}>Cancel</button>
                </div>
              ) : (
                <button type="button" className="btn lg google" onClick={continueWithGoogle} disabled={busy}>
                  <GoogleMark />Continue with Google
                </button>
              )}
              <div className="divider">or sign in with email</div>
            </>
          ) : null}

          <label htmlFor="email">Email</label>
          <input id="email" className="field" type="email" autoComplete="username" autoFocus={!initialEmail} value={email}
            onChange={(event) => setEmail(event.target.value)} />
          <label htmlFor="password">
            Password
            <button type="button" onClick={() => setForgot(true)}>Forgot password?</button>
          </label>
          <input id="password" className="field" type="password" autoComplete="current-password" autoFocus={Boolean(initialEmail)} value={password}
            onChange={(event) => setPassword(event.target.value)} />
          {error ? (
            <div className="signin-error" role="alert">
              {error}
              {error === MESSAGES["no-account"] ? <> <button type="button" className="signin-error-link inline" onClick={() => ch.app.openExternal(JOIN_URL)}>Learn how to join</button>.</> : null}
              {error === MESSAGES.temp_password_expired ? <button type="button" className="signin-error-link" onClick={() => setForgot(true)}>Forgot password?</button> : null}
            </div>
          ) : null}
          <button type="submit" className="btn honey lg" style={{ marginTop: 10 }} disabled={busy || googleWaiting}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
        )}
        {inviteHelp || forgot ? null : (
          <button type="button" className="btn lg signin-invite" onClick={() => setInviteHelp(true)}>Have an invite? Set up your account</button>
        )}
        <p className="signin-foot">Invite-only. Contact your CSM if you don't have access yet.</p>
      </div>
    </div>
  );
}
