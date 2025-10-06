import express from "express";
import fetch from "node-fetch";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

dotenv.config();

const app = express();

// ✅ CORS sadece senin domainine izin veriyor
app.use(cors({
  origin: "https://fivemhub.lol",  // kendi domainin
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

app.use(express.json()); // body-parser yerine

// 🔹 Ngrok warning bypass
app.use((req, res, next) => {
  res.setHeader("ngrok-skip-browser-warning", "true");
  next();
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ===================
// Statik dosya servisi
// ===================
app.use(express.static(path.join(__dirname, "public")));
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// ===================
// FiveM Sunucu API’si
// ===================
const SERVERS = {
  alesta: { host: "alestarp.com", port: 30120 },
  athena: { host: "188.240.81.140", port: 30120 },
  boz: { host: "46.203.182.100", port: 30120 },
};

async function fetchJSON(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

app.get("/api/players/:server", async (req, res) => {
  const s = SERVERS[req.params.server];
  if (!s) return res.status(404).json({ error: "unknown server" });

  const base = `http://${s.host}:${s.port}`;
  try {
    const players = await fetchJSON(`${base}/players.json`);
    let max = players.length;

    try {
      const info = await fetchJSON(`${base}/info.json`);
      const vars = info?.vars || {};
      max =
        parseInt(
          vars.sv_maxClients || vars.sv_maxclients || info?.maxPlayers || max,
          10
        ) || max;
    } catch {}

    res.json({ count: players.length, max });
  } catch (e) {
    res.json({ error: true, message: e.message });
  }
});

// ===================
// Steam API
// ===================
const STEAM_API_KEY = process.env.STEAM_API_KEY;
const GTA5_APP_ID = 271590;

async function resolveSteamId(input) {
  if (/^\d{17}$/.test(input)) return input;

  let vanityUrl = null;
  const profileMatch = input.match(/steamcommunity\.com\/profiles\/(\d{17})/);
  if (profileMatch) return profileMatch[1];

  const vanityMatch = input.match(/steamcommunity\.com\/id\/([^/]+)/);
  if (vanityMatch) vanityUrl = vanityMatch[1];
  else vanityUrl = input.split("/").pop();

  if (!vanityUrl) return null;

  const apiUrl = `https://api.steampowered.com/ISteamUser/ResolveVanityURL/v1/?key=${STEAM_API_KEY}&vanityurl=${vanityUrl}`;
  const response = await fetch(apiUrl);
  const data = await response.json();
  if (data.response && data.response.success === 1) return data.response.steamid;
  return null;
}

async function getGtaVPlaytime(steamId) {
  const apiUrl = `https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?key=${STEAM_API_KEY}&steamid=${steamId}&include_played_free_games=true&format=json`;
  const response = await fetch(apiUrl);
  const data = await response.json();

  if (!data.response || !data.response.games) return 0;

  const gtaVGame = data.response.games.find((g) => g.appid === GTA5_APP_ID);
  if (!gtaVGame) return 0;

  return Math.floor(gtaVGame.playtime_forever / 60);
}

app.get("/api/steam", async (req, res) => {
  const userInput = req.query.input;
  if (!userInput)
    return res.status(400).json({ message: "Steam girişi (URL veya ID) gerekli." });

  if (!STEAM_API_KEY)
    return res.status(500).json({ message: "Steam API anahtarı yapılandırılmamış." });

  try {
    const steamId = await resolveSteamId(userInput);
    if (!steamId)
      return res.status(404).json({
        message: "Geçerli bir Steam ID bulunamadı. Profilin herkese açık olduğundan emin olun.",
      });

    const gtaVHours = await getGtaVPlaytime(steamId);
    res.status(200).json({ steamId, gtaVHours });
  } catch (error) {
    console.error("Steam API hatası:", error);
    res.status(500).json({ message: error.message || "Steam verisi alınamadı." });
  }
});

// ===================
// Discord OAuth
// ===================
const CLIENT_ID = process.env.CLIENT_ID;
const CLIENT_SECRET = process.env.CLIENT_SECRET;
const REDIRECT_URI = process.env.REDIRECT_URI;

const fivemGuilds = [
  // Whitelist
  "915996805135749181", // Örn: fave
];

app.post("/api/discord-oauth", async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: "Code gerekli" });

  try {
    const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenData.access_token)
      return res.status(400).json({ error: "Invalid token response", details: tokenData });

    const access_token = tokenData.access_token;

    const userRes = await fetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    const userData = await userRes.json();

    const guildsRes = await fetch("https://discord.com/api/users/@me/guilds", {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    const guildsData = await guildsRes.json();

    const filteredGuilds = guildsData.filter((g) => fivemGuilds.includes(g.id));

    res.json({ user: userData, guilds: filteredGuilds });
  } catch (err) {
    console.error("Discord OAuth hatası:", err);
    res.status(500).json({ error: "Discord OAuth failed", details: err.message });
  }
});

app.post("/api/discord-refresh", async (req, res) => {
  const { access_token } = req.body;
  if (!access_token) return res.status(400).json({ error: "access_token gerekli" });

  try {
    const guildsRes = await fetch("https://discord.com/api/users/@me/guilds", {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    const guildsData = await guildsRes.json();
    const filteredGuilds = guildsData.filter((g) => fivemGuilds.includes(g.id));
    res.json({ guilds: filteredGuilds });
  } catch (err) {
    console.error("Discord refresh hatası:", err);
    res.status(500).json({ error: "Guild refresh failed", details: err.message });
  }
});

// ===================
// Sunucu Çalıştır
// ===================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 API running on http://localhost:${PORT}`));
