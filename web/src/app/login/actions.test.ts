import { beforeEach, describe, expect, it, vi } from "vitest";
import { loginAction } from "./actions";

const mocks = vi.hoisted(() => {
  class AuthError extends Error {}
  class CredentialsSignin extends AuthError {
    code = "credentials";
  }

  return {
    AuthError,
    CredentialsSignin,
    redirect: vi.fn((url: string) => {
      throw new Error(`REDIRECT:${url}`);
    }),
    signIn: vi.fn(),
    signOut: vi.fn(),
  };
});

vi.mock("next-auth", () => ({ AuthError: mocks.AuthError, CredentialsSignin: mocks.CredentialsSignin }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/auth", () => ({
  signIn: mocks.signIn,
  signOut: mocks.signOut,
}));

function loginForm() {
  const form = new FormData();
  form.set("email", " User@Example.com ");
  form.set("password", "secret");
  form.set("callbackUrl", "/jornada");
  return form;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.signIn.mockReset();
});

describe("loginAction", () => {
  it("passes normalized credentials to the shared authentication boundary", async () => {
    mocks.signIn.mockResolvedValue(undefined);

    await expect(loginAction(loginForm())).rejects.toThrow(
      "REDIRECT:/jornada",
    );

    expect(mocks.signIn).toHaveBeenCalledWith("credentials", {
      email: "user@example.com",
      password: "secret",
      redirect: false,
    });
    expect(mocks.signIn).toHaveBeenCalledTimes(1);
  });

  it("redirects authentication failures without losing the callback URL", async () => {
    mocks.signIn.mockRejectedValueOnce(new mocks.AuthError());

    await expect(loginAction(loginForm())).rejects.toThrow(
      "REDIRECT:/login?error=credentials&callbackUrl=%2Fjornada",
    );
    expect(mocks.redirect).not.toHaveBeenCalledWith("/jornada");
  });

  it("carries a login cooldown to the login page", async () => {
    const error = new mocks.CredentialsSignin();
    error.code = "rate-73";
    mocks.signIn.mockRejectedValueOnce(error);

    await expect(loginAction(loginForm())).rejects.toThrow(
      "REDIRECT:/login?error=CredentialsSignin&code=rate-73&callbackUrl=%2Fjornada",
    );
  });

  it("reports a failure inside authentication as temporary unavailability, not as a wrong password", async () => {
    const error = Object.assign(new mocks.AuthError(), { type: "CallbackRouteError" });
    mocks.signIn.mockRejectedValueOnce(error);

    await expect(loginAction(loginForm())).rejects.toThrow(
      "REDIRECT:/login?error=unavailable&callbackUrl=%2Fjornada",
    );
  });

  it.each([
    "/\\attacker.example",
    "/\t/attacker.example",
    "/.//attacker.example",
    "//attacker.example",
    "https://attacker.example/x",
    "attacker.example",
    "",
  ])("never leaves the site after login for callbackUrl %j", async (callbackUrl) => {
    mocks.signIn.mockResolvedValue(undefined);
    const form = loginForm();
    form.set("callbackUrl", callbackUrl);

    await expect(loginAction(form)).rejects.toThrow(/^REDIRECT:\/dashboard$/);
  });

  it("keeps the path, query and fragment of a local callback", async () => {
    mocks.signIn.mockResolvedValue(undefined);
    const form = loginForm();
    form.set("callbackUrl", "/jornada/historico?pagina=2#lista");

    await expect(loginAction(form)).rejects.toThrow(/^REDIRECT:\/jornada\/historico\?pagina=2#lista$/);
  });

  it("propagates unexpected authentication failures without a success redirect", async () => {
    const error = new Error("Authentication service unavailable");
    mocks.signIn.mockRejectedValueOnce(error);

    await expect(loginAction(loginForm())).rejects.toBe(error);
    expect(mocks.redirect).not.toHaveBeenCalled();
  });
});
