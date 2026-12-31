const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");
const express = require("express");
const multer = require("multer");
const nodemailer = require("nodemailer");

const scrypt = promisify(crypto.scrypt);
const root = __dirname;
const publicDirectory = path.join(root, "public");
const dataDirectory = path.resolve(process.env.TALENT_VAULT_DATA_DIR || path.join(root, "data"));
const uploadDirectory = path.resolve(process.env.TALENT_VAULT_UPLOAD_DIR || path.join(root, "private_uploads"));
const databasePath = path.join(dataDirectory, "talent-vault.sqlite");
const port = Number(process.env.PORT || 3000);
const production = process.env.NODE_ENV === "production";
const sessionDurationMs = 7 * 24 * 60 * 60 * 1000;
const maxCvBytes = 10 * 1024 * 1024;
const maxProfileImageBytes = 5 * 1024 * 1024;
const maxInterviewVideoBytes = 30 * 1024 * 1024;
const loginAttempts = new Map();
const cruiseShipJobCategories = [
  { label: "Deck & Navigation", titles: ["Captain / Master", "Chief Officer", "Second Officer", "Third Officer", "Deck Cadet", "Bosun", "Able Seafarer", "Ordinary Seafarer", "Safety Officer", "Security Officer"] },
  { label: "Marine Engineering", titles: ["Chief Engineer", "Second Engineer", "Third Engineer", "Fourth Engineer", "Electro-Technical Officer", "Marine Electrician", "Motorman", "Oiler", "Wiper", "Refrigeration Engineer", "Plumber", "HVAC Technician"] },
  { label: "Guest Services & Entertainment", titles: ["Hotel Director", "Purser", "Guest Services Manager", "Guest Services Officer", "Receptionist", "Concierge", "Cruise Director", "Activities Manager", "Entertainment Host", "Youth Counselor", "Shore Excursions Manager", "Shore Excursions Staff"] },
  { label: "Food & Beverage", titles: ["Executive Chef", "Sous Chef", "Chef de Partie", "Commis Chef", "Pastry Chef", "Baker", "Galley Steward", "Restaurant Manager", "Maître d'hôtel", "Waiter / Waitress", "Assistant Waiter", "Assistant Waiter / Waitress", "Assistant Server", "Dining Room Server", "Buffet Attendant", "Room Service Waiter", "Bartender", "Barista", "Sommelier"] },
  { label: "Housekeeping", titles: ["Housekeeping Manager", "Cabin Steward / Attendant", "Public Area Attendant", "Laundry Attendant"] },
  { label: "Wellness & Medical", titles: ["Spa Manager", "Massage Therapist", "Beautician", "Fitness Instructor", "Personal Trainer", "Ship Nurse", "Ship Doctor"] },
  { label: "Casino Operations", titles: ["Casino Manager", "Slot Technician", "Casino Cashier", "Casino Dealer", "Casino Host/Hostess"] },
  { label: "Retail & Other", titles: ["Retail Manager", "Retail Associate", "Photographer", "IT Officer", "Human Resources Officer", "Environmental Officer"] }
];
const cruiseShipJobTitles = new Set(cruiseShipJobCategories.flatMap((category) => category.titles));
const experienceYearOptions = ["No experience yet", "Less than 1 year", "1-2 years", "3-5 years", "6-10 years", "More than 10 years"];
const languageOptions = [
  "English", "Albanian", "Basque", "Belarusian", "Bosnian", "Bulgarian", "Catalan", "Croatian", "Czech",
  "Danish", "Dutch", "Estonian", "Finnish", "French", "Galician", "German", "Greek", "Hungarian",
  "Icelandic", "Irish", "Italian", "Latvian", "Lithuanian", "Luxembourgish", "Macedonian", "Maltese",
  "Norwegian", "Polish", "Portuguese", "Romanian", "Russian", "Serbian", "Slovak", "Slovenian", "Spanish",
  "Swedish", "Turkish", "Ukrainian", "Welsh"
];
const qualificationOptions = [
  "No formal qualification", "Secondary school / high school", "Vocational or trade certificate",
  "Diploma", "Associate degree", "Bachelor's degree", "Postgraduate diploma", "Master's degree",
  "Doctorate / PhD", "Professional licence or certification"
];
const regionNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "code" });
const excludedRegionCodes = new Set(["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"]);
const nationalityOptions = [];
const nationalityNames = new Set();
for (let first = 65; first <= 90; first += 1) {
  for (let second = 65; second <= 90; second += 1) {
    const code = String.fromCharCode(first, second);
    const regionName = regionNames.of(code);
    if (regionName && regionName !== code && !excludedRegionCodes.has(code)) {
      const key = regionName.normalize("NFKC").toLocaleLowerCase("en");
      if (!nationalityNames.has(key)) {
        nationalityNames.add(key);
        nationalityOptions.push(regionName);
      }
    }
  }
}
nationalityOptions.sort((left, right) => left.localeCompare(right));

fs.mkdirSync(dataDirectory, { recursive: true });
fs.mkdirSync(uploadDirectory, { recursive: true });

const database = new DatabaseSync(databasePath);
database.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'candidate' CHECK (role IN ('candidate', 'admin')),
    email_verified INTEGER NOT NULL DEFAULT 1 CHECK (email_verified IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS employer_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    organization TEXT NOT NULL,
    approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    csrf_hash TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS password_resets_user ON password_resets(user_id);
  CREATE TABLE IF NOT EXISTS email_verification_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS email_verification_tokens_user ON email_verification_tokens(user_id);
  CREATE TABLE IF NOT EXISTS candidate_profiles (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    phone TEXT,
    interest TEXT,
    profession TEXT,
    experience_years TEXT,
    languages_json TEXT NOT NULL DEFAULT '[]',
    highest_qualification TEXT,
    nationality TEXT,
    skills_json TEXT NOT NULL DEFAULT '[]',
    has_passport INTEGER CHECK (has_passport IN (0, 1)),
    passport_valid_18_months INTEGER CHECK (passport_valid_18_months IN (0, 1)),
    cruise_ship_experience INTEGER CHECK (cruise_ship_experience IN (0, 1)),
    criminal_record INTEGER CHECK (criminal_record IN (0, 1)),
    visa_denied INTEGER CHECK (visa_denied IN (0, 1)),
    references_json TEXT NOT NULL DEFAULT '[]',
    reference_consent INTEGER NOT NULL DEFAULT 0,
    employer_consent INTEGER NOT NULL DEFAULT 0 CHECK (employer_consent IN (0, 1)),
    cv_filename TEXT,
    cv_path TEXT,
    photo_filename TEXT,
    photo_path TEXT,
    verified INTEGER NOT NULL DEFAULT 0,
    reference_verification_json TEXT NOT NULL DEFAULT '[false,false]',
    verified_at TEXT,
    interview_unlocked_at TEXT,
    interview_profession TEXT,
    interview_video_filename TEXT,
    interview_video_path TEXT,
    interview_video_content_type TEXT,
    interview_completed_at TEXT,
    interview_consent_at TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);
const profileColumns = database.prepare("PRAGMA table_info(candidate_profiles)").all();
const userColumns = database.prepare("PRAGMA table_info(users)").all();
if (!userColumns.some((column) => column.name === "email_verified")) {
  database.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1 CHECK (email_verified IN (0, 1))");
}
if (!profileColumns.some((column) => column.name === "reference_verification_json")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN reference_verification_json TEXT NOT NULL DEFAULT '[false,false]'");
}
if (!profileColumns.some((column) => column.name === "photo_filename")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN photo_filename TEXT");
}
if (!profileColumns.some((column) => column.name === "photo_path")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN photo_path TEXT");
}
if (!profileColumns.some((column) => column.name === "profession")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN profession TEXT");
}
if (!profileColumns.some((column) => column.name === "experience_years")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN experience_years TEXT");
}
if (!profileColumns.some((column) => column.name === "languages_json")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN languages_json TEXT NOT NULL DEFAULT '[]'");
}
if (!profileColumns.some((column) => column.name === "highest_qualification")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN highest_qualification TEXT");
}
if (!profileColumns.some((column) => column.name === "nationality")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN nationality TEXT");
}
if (!profileColumns.some((column) => column.name === "passport_valid_18_months")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN passport_valid_18_months INTEGER CHECK (passport_valid_18_months IN (0, 1))");
}
if (!profileColumns.some((column) => column.name === "cruise_ship_experience")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN cruise_ship_experience INTEGER CHECK (cruise_ship_experience IN (0, 1))");
}
if (!profileColumns.some((column) => column.name === "criminal_record")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN criminal_record INTEGER CHECK (criminal_record IN (0, 1))");
}
if (!profileColumns.some((column) => column.name === "visa_denied")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN visa_denied INTEGER CHECK (visa_denied IN (0, 1))");
}
if (!profileColumns.some((column) => column.name === "skills_json")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN skills_json TEXT NOT NULL DEFAULT '[]'");
}
if (!profileColumns.some((column) => column.name === "employer_consent")) {
  database.exec("ALTER TABLE candidate_profiles ADD COLUMN employer_consent INTEGER NOT NULL DEFAULT 0");
}
[
  ["interview_unlocked_at", "TEXT"],
  ["interview_profession", "TEXT"],
  ["interview_video_filename", "TEXT"],
  ["interview_video_path", "TEXT"],
  ["interview_video_content_type", "TEXT"],
  ["interview_completed_at", "TEXT"],
  ["interview_consent_at", "TEXT"]
].forEach(([name, type]) => {
  if (!profileColumns.some((column) => column.name === name)) {
    database.exec(`ALTER TABLE candidate_profiles ADD COLUMN ${name} ${type}`);
  }
});
database.prepare(`
  UPDATE candidate_profiles
  SET reference_verification_json = CASE WHEN verified = 1 THEN '[true,true]' ELSE '[false,false]' END
  WHERE reference_verification_json = '[false,false]'
`).run();

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

async function hashPassword(password, salt = crypto.randomBytes(16)) {
  const derived = await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return { salt: salt.toString("hex"), hash: derived.toString("hex") };
}

function cookieValue(request, name) {
  const cookieHeader = request.headers.cookie || "";
  const entry = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return entry ? entry.slice(name.length + 1) : "";
}

function setCookies(response, sessionToken, csrfToken) {
  const secure = production ? "; Secure" : "";
  response.setHeader("Set-Cookie", [
    `tv_session=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionDurationMs / 1000}${secure}`,
    `tv_csrf=${csrfToken}; SameSite=Strict; Path=/; Max-Age=${sessionDurationMs / 1000}${secure}`
  ]);
}

function clearCookies(response) {
  const secure = production ? "; Secure" : "";
  response.setHeader("Set-Cookie", [
    `tv_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
    `tv_csrf=; SameSite=Strict; Path=/; Max-Age=0${secure}`
  ]);
}

function issueCsrfCookie(response, token) {
  const secure = production ? "; Secure" : "";
  response.setHeader("Set-Cookie", `tv_csrf=${token}; SameSite=Strict; Path=/; Max-Age=${sessionDurationMs / 1000}${secure}`);
}

function getSession(request) {
  const token = cookieValue(request, "tv_session");
  if (!token) return null;
  const session = database.prepare(`
    SELECT sessions.token_hash, sessions.csrf_hash, sessions.expires_at,
           users.id, users.name, users.email,
           CASE WHEN users.role = 'admin' THEN 'admin'
                WHEN employer_accounts.user_id IS NOT NULL THEN 'employer'
                ELSE users.role END AS role,
           employer_accounts.approved AS employer_approved
    FROM sessions JOIN users ON users.id = sessions.user_id
    LEFT JOIN employer_accounts ON employer_accounts.user_id = users.id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(hashToken(token), Date.now());
  return session || null;
}

function requireAuthentication(request, response, next) {
  const session = getSession(request);
  if (!session) return response.status(401).json({ error: "Please log in to continue." });
  if (session.role === "employer" && session.employer_approved !== 1) {
    return response.status(403).json({ error: "Employer access has not been approved." });
  }
  request.auth = {
    session,
    user: { id: session.id, name: session.name, email: session.email, role: session.role }
  };
  next();
}

function requireApprovedEmployer(request, response, next) {
  if (request.auth.user.role !== "employer" || request.auth.session.employer_approved !== 1) {
    return response.status(403).json({ error: "Approved employer access is required." });
  }
  next();
}

function requireCandidate(request, response, next) {
  if (request.auth.user.role !== "candidate") {
    return response.status(403).json({ error: "Candidate profile access is required." });
  }
  next();
}

function requireCsrf(request, response, next) {
  const origin = request.get("origin");
  const expectedOrigin = `${request.protocol}://${request.get("host")}`;
  if (origin && origin !== expectedOrigin) {
    return response.status(403).json({ error: "Request origin was not accepted." });
  }

  const cookieToken = cookieValue(request, "tv_csrf");
  const headerToken = request.get("x-csrf-token");
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(cookieToken) || !safeEqual(cookieToken, headerToken)) {
    return response.status(403).json({ error: "Refresh the page and try again." });
  }

  const session = getSession(request);
  if (session && !safeEqual(hashToken(cookieToken), session.csrf_hash)) {
    return response.status(403).json({ error: "Refresh the page and try again." });
  }

  next();
}

function issueSession(response, userId) {
  database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
  const sessionToken = crypto.randomBytes(32).toString("base64url");
  const csrfToken = crypto.randomBytes(32).toString("base64url");
  database.prepare("INSERT INTO sessions (token_hash, csrf_hash, user_id, expires_at) VALUES (?, ?, ?, ?)")
    .run(hashToken(sessionToken), hashToken(csrfToken), userId, Date.now() + sessionDurationMs);
  setCookies(response, sessionToken, csrfToken);
  return csrfToken;
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role };
}

function profileForUser(userId) {
  const row = database.prepare("SELECT * FROM candidate_profiles WHERE user_id = ?").get(userId);
  if (!row) {
    return {
      phone: "",
      interest: "",
      profession: "",
      experienceYears: "",
      languages: [],
      highestQualification: "",
      nationality: "",
      skills: [],
      hasPassport: null,
      passportValid18Months: null,
      cruiseShipExperience: null,
      criminalRecord: null,
      visaDenied: null,
      references: [],
      referenceVerification: [],
      referenceConsent: false,
      cvFilename: "",
      photoFilename: "",
      verified: false,
      verifiedAt: null,
      interviewUnlockedAt: null,
      interviewProfession: "",
      interviewVideoAvailable: false,
      interviewCompletedAt: null,
      interviewConsentAt: null,
      updatedAt: null
    };
  }
  const references = JSON.parse(row.references_json);
  const referenceVerification = JSON.parse(row.reference_verification_json);
  return {
    phone: row.phone || "",
    interest: row.interest || "",
    profession: row.profession || "",
    experienceYears: row.experience_years || "",
    languages: JSON.parse(row.languages_json || "[]"),
    highestQualification: row.highest_qualification || "",
    nationality: row.nationality || "",
    skills: JSON.parse(row.skills_json || "[]"),
    hasPassport: row.has_passport === null ? null : Boolean(row.has_passport),
    passportValid18Months: row.passport_valid_18_months === null
      ? null
      : Boolean(row.passport_valid_18_months),
    cruiseShipExperience: row.cruise_ship_experience === null ? null : Boolean(row.cruise_ship_experience),
    criminalRecord: row.criminal_record === null ? null : Boolean(row.criminal_record),
    visaDenied: row.visa_denied === null ? null : Boolean(row.visa_denied),
    references: references.map((reference, index) => ({
      ...reference,
      verified: Boolean(referenceVerification[index])
    })),
    referenceVerification,
    referenceConsent: Boolean(row.reference_consent),
    cvFilename: row.cv_path && fs.existsSync(row.cv_path) ? row.cv_filename || "" : "",
    photoFilename: row.photo_path && fs.existsSync(row.photo_path) ? row.photo_filename || "" : "",
    verified: references.length === 2 && referenceVerification.length === 2 && referenceVerification.every(Boolean),
    verifiedAt: row.verified_at,
    interviewUnlockedAt: row.interview_unlocked_at,
    interviewProfession: row.interview_profession || "",
    interviewVideoAvailable: Boolean(row.interview_video_path && fs.existsSync(row.interview_video_path)),
    interviewCompletedAt: row.interview_completed_at,
    interviewConsentAt: row.interview_consent_at,
    updatedAt: row.updated_at
  };
}

function validateEmail(email) {
  return typeof email === "string" &&
    email.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function normalizeSkills(value) {
  if (typeof value !== "string") return [];
  const skills = [];
  const seen = new Set();
  for (const entry of value.split(",")) {
    const skill = cleanText(entry, 50);
    const key = skill.toLowerCase();
    if (skill && !seen.has(key) && skills.length < 20) {
      skills.push(skill);
      seen.add(key);
    }
  }
  return skills;
}

function normalizeLanguages(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) return null;
  const languages = [];
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length > 40) return null;
    const language = cleanText(entry, 40);
    if (!language) return null;
    const key = language.toLocaleLowerCase("en");
    if (!seen.has(key)) {
      languages.push(language);
      seen.add(key);
    }
  }
  return languages.length ? languages : null;
}

function validateReferences(value) {
  return Array.isArray(value) &&
    value.length === 2 &&
    value.every((reference) => {
      if (!reference || typeof reference !== "object") return false;
      const name = cleanText(reference.name, 120);
      const relationship = cleanText(reference.relationship, 120);
      const email = cleanText(reference.email, 254);
      const phone = cleanText(reference.phone, 40);
      return name.length >= 2 &&
        relationship.length >= 2 &&
        (Boolean(email) || Boolean(phone)) &&
        (!email || validateEmail(email));
    });
}

function validateReferencesForAdmin(value) {
  return Array.isArray(value) && value.length === 2 && value.every((reference) => {
    if (!reference || typeof reference !== "object") return false;
    const name = cleanText(reference.name, 120);
    const relationship = cleanText(reference.relationship, 120);
    const email = cleanText(reference.email, 254);
    const phone = cleanText(reference.phone, 40);
    const validEmail = email && validateEmail(email);
    return name.length >= 2 && relationship.length >= 2 && (Boolean(phone) || Boolean(validEmail));
  });
}

function normalizeReferences(references) {
  return references.map((reference) => ({
    name: cleanText(reference.name, 120),
    relationship: cleanText(reference.relationship, 120),
    email: cleanText(reference.email, 254).toLowerCase(),
    phone: cleanText(reference.phone, 40)
  }));
}

function asyncRoute(handler) {
  return (request, response, next) => Promise.resolve(handler(request, response, next)).catch(next);
}

function rateLimitKey(request) {
  return request.ip;
}

function tooManyAttempts(key) {
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (entry.resetAt <= Date.now()) {
    loginAttempts.delete(key);
    return false;
  }
  return entry.count >= 8;
}

function recordFailedAttempt(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
  } else {
    entry.count += 1;
  }
}

const uploadStorage = multer.diskStorage({
  destination: uploadDirectory,
  filename: (_request, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    callback(null, `${crypto.randomUUID()}${extension}`);
  }
});
const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: maxCvBytes, files: 2 },
  fileFilter: (_request, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    const accepted = file.fieldname === "cv"
      ? {
          ".pdf": ["application/pdf"],
          ".doc": ["application/msword", "application/octet-stream"],
          ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/octet-stream"]
        }
      : file.fieldname === "profileImage"
        ? {
            ".jpg": ["image/jpeg"],
            ".jpeg": ["image/jpeg"],
            ".png": ["image/png"],
            ".webp": ["image/webp"]
          }
        : {};
    if (!accepted[extension] || !accepted[extension].includes(file.mimetype)) {
      return callback(new Error(file.fieldname === "profileImage"
        ? "Upload a JPG, PNG, or WEBP profile photo."
        : "Upload a PDF, DOC, or DOCX CV."));
    }
    callback(null, true);
  }
});
const interviewUpload = multer({
  storage: uploadStorage,
  limits: { fileSize: maxInterviewVideoBytes, files: 1 },
  fileFilter: (_request, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    const accepted = extension === ".webm"
      ? file.mimetype === "video/webm"
      : extension === ".mp4" && file.mimetype === "video/mp4";
    if (!accepted) return callback(new Error("Interview videos must be WEBM or MP4."));
    callback(null, true);
  }
});

async function validCvSignature(file) {
  const handle = await fs.promises.open(file.path, "r");
  try {
    const signature = Buffer.alloc(8);
    const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
    const bytes = signature.subarray(0, bytesRead);
    const extension = path.extname(file.originalname).toLowerCase();
    if (extension === ".pdf") return bytes.subarray(0, 5).toString() === "%PDF-";
    if (extension === ".doc") return bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    return extension === ".docx" && bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  } finally {
    await handle.close();
  }
}

async function validProfileImageSignature(file) {
  if (file.size > maxProfileImageBytes) return false;
  const handle = await fs.promises.open(file.path, "r");
  try {
    const signature = Buffer.alloc(12);
    const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
    const bytes = signature.subarray(0, bytesRead);
    const extension = path.extname(file.originalname).toLowerCase();
    if (extension === ".jpg" || extension === ".jpeg") {
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    }

    if (extension === ".png") {
      return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    return extension === ".webp" &&
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString() === "RIFF" &&
      bytes.subarray(8, 12).toString() === "WEBP";
  } finally {
    await handle.close();
  }
}

async function validInterviewVideoSignature(file) {
  if (file.size > maxInterviewVideoBytes) return false;
  const handle = await fs.promises.open(file.path, "r");
  try {
    const signature = Buffer.alloc(12);
    const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
    const bytes = signature.subarray(0, bytesRead);
    const extension = path.extname(file.originalname).toLowerCase();
    if (extension === ".webm") return bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    return extension === ".mp4" && bytes.subarray(4, 8).toString() === "ftyp";
  } finally {
    await handle.close();
  }
}

function hasSmtpConfiguration() {
  return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
}

async function sendConfiguredEmail({ to, subject, text }) {
  const smtpUser = process.env.SMTP_USER;
  const smtpPassword = process.env.SMTP_PASS;
  if (!smtpUser || !smtpPassword) {
    console.error("Email was not sent. Configure SMTP_USER and SMTP_PASS in .env.");
    return false;
  }

  const smtpPort = Number(process.env.SMTP_PORT || 465);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port: smtpPort,
      secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "true" : smtpPort === 465,
      auth: { user: smtpUser, pass: smtpPassword },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000
    });
    try {
      await transporter.sendMail({
        from: `"Talent Vault" <${smtpUser}>`,
        to,
        subject,
        text
      });
      transporter.close();
      return true;
    } catch (error) {
      transporter.close();
      const transientConnectionError = ["EDNS", "EAI_AGAIN", "ECONNECTION", "ESOCKET", "ETIMEDOUT"].includes(error.code) ||
        /DNS lookup.*timed out|connection timeout/i.test(error.message);
      if (attempt === 0 && transientConnectionError) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        continue;
      }
      console.error("Email could not be sent:", error.message);
      return false;
    }
  }
  return false;
}

async function notifyAdminOfProfileSave() {
  const recipient = process.env.ADMIN_NOTIFICATION_EMAIL || "coe3101@gmail.com";
  const portalUrl = process.env.APP_BASE_URL || `http://localhost:${port}`;
  return sendConfiguredEmail({
    to: recipient,
    subject: "Talent Vault: Candidate profile ready for review",
    text: `A candidate has saved or updated a profile. Sign in to the admin portal to review it:\n${portalUrl}\n\nCandidate details and CVs are intentionally not included in this email.`
  });
}

async function sendCandidateEmailVerification(userId, email, name) {
  database.prepare("DELETE FROM email_verification_tokens WHERE user_id = ? OR expires_at <= ?")
    .run(userId, Date.now());
  const token = crypto.randomBytes(32).toString("base64url");
  database.prepare("INSERT INTO email_verification_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(hashToken(token), userId, Date.now() + 24 * 60 * 60 * 1000);
  const portalUrl = (process.env.APP_BASE_URL || `http://localhost:${port}`).replace(/\/+$/, "");
  const confirmationUrl = `${portalUrl}/?verifyToken=${encodeURIComponent(token)}#account`;
  return sendConfiguredEmail({
    to: email,
    subject: "Talent Vault: Confirm your email address",
    text: `Hello ${name},\n\nConfirm your email address to activate your Talent Vault candidate account:\n${confirmationUrl}\n\nThis link expires in 24 hours. If you did not create this account, you can ignore this message.`
  });
}

async function sendCandidateInterviewInvitation(email, name) {
  const portalUrl = (process.env.APP_BASE_URL || `http://localhost:${port}`).replace(/\/+$/, "");
  const firstName = name.trim().split(/\s+/)[0] || name;
  return sendConfiguredEmail({
    to: email,
    subject: "Talent Vault: Your mock interview is ready",
    text: `Dear ${firstName},\n\nCongratulations on completing the verification stage.\n\nWe are pleased to invite you to complete your interview, which will allow us to get to know you better. This is an opportunity to demonstrate your confidence, communication skills, and ability to handle real guest situations beyond what is reflected on your CV.\n\n*Interview Details:*\n- 3 profession-related questions\n- Up to 1 minute to respond to each question\n- You may submit the interview only once. Please ensure you are in a quiet, well-lit environment before you begin.\n\n*Before You Start:*\nPlease allow camera and microphone access and consent to recording.\n\n*To Begin:*\nSign in to your account or click on the interview link to proceed:\n${portalUrl}/interview\n\nIf you have already completed your interview, please disregard this message.\n\nWe wish you every success, ${firstName}. We look forward to reviewing your interview.`
  });
}

const app = express();
if (process.env.TRUST_PROXY === "1") app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((request, response, next) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  response.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'");
  if (request.path.startsWith("/api/")) response.setHeader("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "32kb" }));

app.get("/api/profile-options", (_request, response) => {
  response.json({
    jobCategories: cruiseShipJobCategories,
    experienceYears: experienceYearOptions,
    languages: languageOptions,
    qualifications: qualificationOptions,
    nationalities: nationalityOptions
  });
});

app.get("/api/session", (request, response) => {
  database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
  const session = getSession(request);
  let csrfToken = cookieValue(request, "tv_csrf");

  if (session) {
    if (!csrfToken || !safeEqual(hashToken(csrfToken), session.csrf_hash)) {
      csrfToken = crypto.randomBytes(32).toString("base64url");
      database.prepare("UPDATE sessions SET csrf_hash = ? WHERE token_hash = ?")
        .run(hashToken(csrfToken), session.token_hash);
      issueCsrfCookie(response, csrfToken);
    }
    return response.json({ user: publicUser(session), csrfToken });
  }

  if (!csrfToken || !/^[A-Za-z0-9_-]{40,60}$/.test(csrfToken)) {
    csrfToken = crypto.randomBytes(32).toString("base64url");
    issueCsrfCookie(response, csrfToken);
  }
  response.json({ user: null, csrfToken });
});

app.post("/api/auth/register", requireCsrf, asyncRoute(async (request, response) => {
  const name = cleanText(request.body.name, 120);
  const email = cleanText(request.body.email, 254).toLowerCase();
  const password = request.body.password;
  if (name.length < 2 || !validateEmail(email) || typeof password !== "string" || password.length < 10 || password.length > 128) {
    return response.status(400).json({ error: "Enter your name, a valid email address, and a password of at least 10 characters." });
  }
  const registrationKey = `register:${request.ip}`;
  if (tooManyAttempts(registrationKey)) return response.status(429).json({ error: "Too many registration attempts. Please try again in 15 minutes." });

  const salt = crypto.randomBytes(16);
  const passwordHash = await hashPassword(password, salt);
  let userId;
  try {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = database.prepare(`
        INSERT INTO users (name, email, password_salt, password_hash, email_verified)
        VALUES (?, ?, ?, ?, 0)
      `).run(name, email, passwordHash.salt, passwordHash.hash);
      userId = Number(result.lastInsertRowid);
      database.prepare("INSERT INTO candidate_profiles (user_id) VALUES (?)").run(userId);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    if (error.errcode === 2067 || String(error.message || "").includes("users.email")) {
      return response.status(409).json({ error: "An account with this email already exists. Please log in instead." });
    }
    throw error;
  }

  recordFailedAttempt(registrationKey);
  const emailConfirmationSent = await sendCandidateEmailVerification(userId, email, name);
  response.status(201).json({
    message: emailConfirmationSent
      ? "Registration successful. Check your email and confirm your address before logging in."
      : "Your account was created, but the confirmation email could not be sent. Use the resend option or contact Talent Vault.",
    email,
    emailConfirmationSent
  });
}));

app.post("/api/auth/email-verification/confirm", requireCsrf, (request, response) => {
  const token = typeof request.body.token === "string" ? request.body.token.trim() : "";
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
    return response.status(400).json({ error: "This confirmation link is invalid or has expired." });
  }
  const verification = database.prepare(`
    SELECT email_verification_tokens.user_id
    FROM email_verification_tokens
    JOIN users ON users.id = email_verification_tokens.user_id
    WHERE email_verification_tokens.token_hash = ?
      AND email_verification_tokens.expires_at > ?
      AND users.email_verified = 0
      AND users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
  `).get(hashToken(token), Date.now());
  if (!verification) {
    return response.status(400).json({ error: "This confirmation link is invalid or has expired. Request a new email and try again." });
  }
  database.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").run(verification.user_id);
  database.prepare("DELETE FROM email_verification_tokens WHERE user_id = ?").run(verification.user_id);
  response.json({ message: "Your email is confirmed. You can now log in." });
});

app.post("/api/auth/email-verification/resend", requireCsrf, asyncRoute(async (request, response) => {
  const email = cleanText(request.body.email, 254).toLowerCase();
  if (!validateEmail(email)) return response.status(400).json({ error: "Enter the email address you used to register." });
  const key = `email-verification:${rateLimitKey(request)}`;
  if (tooManyAttempts(key)) {
    return response.status(429).json({ error: "Too many confirmation requests. Please try again in 15 minutes." });
  }
  recordFailedAttempt(key);

  const user = database.prepare(`
    SELECT users.id, users.name, users.email
    FROM users
    WHERE users.email = ? AND users.role = 'candidate' AND users.email_verified = 0
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
  `).get(email);
  let emailSent = false;
  if (user && hasSmtpConfiguration()) {
    emailSent = await sendCandidateEmailVerification(user.id, user.email, user.name);
  }
  response.json({
    message: emailSent
      ? "If an unconfirmed candidate account exists for that email, a new confirmation email has been sent."
      : "The confirmation email could not be delivered. Check the SMTP settings and try again.",
    emailSent
  });
}));

app.post("/api/employer/register", requireCsrf, asyncRoute(async (request, response) => {
  const name = cleanText(request.body.name, 120);
  const organization = cleanText(request.body.organization, 160);
  const email = cleanText(request.body.email, 254).toLowerCase();
  const password = request.body.password;
  if (name.length < 2 || organization.length < 2 || !validateEmail(email) ||
      typeof password !== "string" || password.length < 10 || password.length > 128) {
    return response.status(400).json({ error: "Enter your name, organization, valid email, and a password of at least 10 characters." });
  }
  const registrationKey = `employer-register:${request.ip}`;
  if (tooManyAttempts(registrationKey)) {
    return response.status(429).json({ error: "Too many employer applications. Please try again in 15 minutes." });
  }

  const passwordHash = await hashPassword(password);
  try {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = database.prepare(`
        INSERT INTO users (name, email, password_salt, password_hash, role)
        VALUES (?, ?, ?, ?, 'candidate')
      `).run(name, email, passwordHash.salt, passwordHash.hash);
      database.prepare("INSERT INTO employer_accounts (user_id, organization) VALUES (?, ?)")
        .run(Number(result.lastInsertRowid), organization);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    if (error.errcode === 2067 || String(error.message || "").includes("users.email")) {
      return response.status(409).json({ error: "An account with this email already exists." });
    }
    throw error;
  }

  recordFailedAttempt(registrationKey);
  const emailNotificationSent = await sendConfiguredEmail({
    to: process.env.ADMIN_NOTIFICATION_EMAIL || "coe3101@gmail.com",
    subject: "Talent Vault: Employer account request",
    text: `A new employer requested access.\n\nName: ${name}\nOrganization: ${organization}\nWork email: ${email}\n\nReview and approve the request in the administrator portal:\n${process.env.APP_BASE_URL || `http://localhost:${port}`}\n\nThe applicant's password is not included in this email.`
  });
  response.status(201).json({
    message: "Employer request received. You can log in after an administrator approves your account.",
    emailNotificationSent
  });
}));

const dummySalt = Buffer.alloc(16, 0x6d);
const dummyHashPromise = hashPassword("not-a-real-password", dummySalt);

app.post("/api/auth/login", requireCsrf, asyncRoute(async (request, response) => {
  const email = cleanText(request.body.email, 254).toLowerCase();
  const password = request.body.password;
  if (!validateEmail(email) || typeof password !== "string" || password.length > 128) {
    return response.status(400).json({ error: "Enter a valid email address and password." });
  }

  const key = rateLimitKey(request);
  if (tooManyAttempts(key)) return response.status(429).json({ error: "Too many sign-in attempts. Please try again in 15 minutes." });

  const user = database.prepare(`
    SELECT users.id, users.name, users.email, users.password_salt, users.password_hash,
           users.email_verified,
           CASE WHEN users.role = 'admin' THEN 'admin'
                WHEN employer_accounts.user_id IS NOT NULL THEN 'employer'
                ELSE users.role END AS role,
           employer_accounts.approved AS employer_approved
    FROM users LEFT JOIN employer_accounts ON employer_accounts.user_id = users.id
    WHERE users.email = ?
  `).get(email);
  const salt = user ? Buffer.from(user.password_salt, "hex") : dummySalt;
  const expectedHash = user ? Buffer.from(user.password_hash, "hex") : await dummyHashPromise;
  const suppliedHash = await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  if (!user || !crypto.timingSafeEqual(suppliedHash, expectedHash)) {
    recordFailedAttempt(key);
    return response.status(401).json({ error: "Email or password is incorrect." });
  }
  if (user.role === "candidate" && user.email_verified !== 1) {
    return response.status(403).json({
      error: "Please confirm your email address before logging in. Check your inbox or request a new confirmation email."
    });
  }
  if (user.role === "employer" && user.employer_approved !== 1) {
    return response.status(403).json({ error: "Your employer account is awaiting administrator approval." });
  }

  loginAttempts.delete(key);
  const csrfToken = issueSession(response, user.id);
  response.json({ user: publicUser(user), csrfToken });
}));

app.post("/api/auth/password-reset/request", requireCsrf, asyncRoute(async (request, response) => {
  const email = cleanText(request.body.email, 254).toLowerCase();
  if (!validateEmail(email)) return response.status(400).json({ error: "Enter a valid email address." });

  const key = `password-reset:${rateLimitKey(request)}`;
  if (tooManyAttempts(key)) {
    return response.status(429).json({ error: "Too many reset requests. Please try again in 15 minutes." });
  }
  recordFailedAttempt(key);

  const user = database.prepare("SELECT id, email FROM users WHERE email = ?").get(email);
  const mailConfigured = hasSmtpConfiguration();
  let emailSent = false;
  if (user && mailConfigured) {
    database.prepare("DELETE FROM password_resets WHERE user_id = ? OR expires_at <= ?").run(user.id, Date.now());
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = hashToken(token);
    const expiresAt = Date.now() + 30 * 60 * 1000;
    database.prepare("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(tokenHash, user.id, expiresAt);
    const resetUrl = new URL("/", process.env.APP_BASE_URL || `http://localhost:${port}`);
    resetUrl.searchParams.set("resetToken", token);
    resetUrl.hash = "account";
    emailSent = await sendConfiguredEmail({
      to: user.email,
      subject: "Talent Vault: Reset your password",
      text: `Use this link within 30 minutes to set a new password:\n${resetUrl.toString()}\n\nIf you did not request this, you can ignore this email.`
    });
    if (!emailSent) {
      database.prepare("DELETE FROM password_resets WHERE token_hash = ?").run(tokenHash);
    }
  }

  response.json({
    message: "If an account exists for that email, password reset instructions will be sent.",
    mailConfigured,
    emailSent
  });
}));

app.post("/api/auth/password-reset/complete", requireCsrf, asyncRoute(async (request, response) => {
  const token = cleanText(request.body.token, 100);
  const password = request.body.password;
  const confirmation = request.body.confirmation;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return response.status(400).json({ error: "This password reset link is invalid or expired. Request a new one." });
  }
  if (typeof password !== "string" || password.length < 10 || password.length > 128) {
    return response.status(400).json({ error: "Choose a password between 10 and 128 characters." });
  }
  if (password !== confirmation) {
    return response.status(400).json({ error: "The passwords do not match." });
  }

  const tokenHash = hashToken(token);
  const reset = database.prepare("SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?")
    .get(tokenHash, Date.now());
  if (!reset) {
    return response.status(400).json({ error: "This password reset link is invalid or expired. Request a new one." });
  }

  const passwordHash = await hashPassword(password);
  database.exec("BEGIN IMMEDIATE");
  try {
    const currentReset = database.prepare("SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?")
      .get(tokenHash, Date.now());
    if (!currentReset) {
      database.exec("ROLLBACK");
      return response.status(400).json({ error: "This password reset link is invalid or expired. Request a new one." });
    }
    database.prepare("UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?")
      .run(passwordHash.salt, passwordHash.hash, currentReset.user_id);
    database.prepare("DELETE FROM sessions WHERE user_id = ?").run(currentReset.user_id);
    database.prepare("DELETE FROM password_resets WHERE user_id = ?").run(currentReset.user_id);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  response.json({ message: "Your password has been updated. Log in with your new password." });
}));

app.delete("/api/session", requireCsrf, (request, response) => {
  const sessionToken = cookieValue(request, "tv_session");
  if (sessionToken) database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(sessionToken));
  clearCookies(response);
  response.json({ message: "You have been logged out." });
});

app.get("/api/profile", requireAuthentication, requireCandidate, (request, response) => {
  response.json({ profile: profileForUser(request.auth.user.id) });
});

app.delete("/api/profile", requireCsrf, requireAuthentication, requireCandidate, asyncRoute(async (request, response) => {
  const profile = database.prepare("SELECT cv_path, photo_path, interview_video_path FROM candidate_profiles WHERE user_id = ?")
    .get(request.auth.user.id);
  const uploadRoot = path.resolve(uploadDirectory);
  const filePaths = [
    profile && profile.cv_path,
    profile && profile.photo_path,
    profile && profile.interview_video_path
  ].filter(Boolean);
  for (const filePath of filePaths) {
    const resolvedPath = path.resolve(filePath);
    const relativePath = path.relative(uploadRoot, resolvedPath);
    if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
      throw new Error("Candidate upload path is outside the private upload directory.");
    }
  }
  for (const filePath of filePaths) {
    try {
      await fs.promises.unlink(filePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const result = database.prepare("DELETE FROM users WHERE id = ? AND role = 'candidate'")
    .run(request.auth.user.id);
  if (!result.changes) return response.status(404).json({ error: "Candidate account could not be found." });
  clearCookies(response);
  response.json({ message: "Your candidate account and associated data have been permanently deleted." });
}));

app.put("/api/profile", requireCsrf, requireAuthentication, requireCandidate, upload.fields([
  { name: "cv", maxCount: 1 },
  { name: "profileImage", maxCount: 1 }
]), asyncRoute(async (request, response) => {
  const uploadedFiles = Object.values(request.files || {}).flat();
  const cvFile = request.files && request.files.cv ? request.files.cv[0] : null;
  const photoFile = request.files && request.files.profileImage ? request.files.profileImage[0] : null;
  const phone = cleanText(request.body.phone, 40);
  const interest = cleanText(request.body.interest, 80);
  const profession = cleanText(request.body.profession, 120);
  const experienceYears = cleanText(request.body.experienceYears, 30);
  const highestQualification = cleanText(request.body.highestQualification, 100);
  const nationality = cleanText(request.body.nationality, 100);
  const skills = normalizeSkills(request.body.skills);
  const passportValid18Months = request.body.passportValid18Months;
  const cruiseShipExperience = request.body.cruiseShipExperience;
  const criminalRecord = request.body.criminalRecord;
  const visaDenied = request.body.visaDenied;
  const languages = (() => {
    try {
      return JSON.parse(request.body.languages || "[]");
    } catch {
      return null;
    }
  })();
  const normalizedLanguages = normalizeLanguages(languages);
  const references = (() => {
    try {
      return JSON.parse(request.body.references || "[]");
    } catch {
      return null;
    }
  })();
  const referenceConsent = request.body.referenceConsent === "true";
  const existing = database.prepare("SELECT cv_path, photo_path, profession FROM candidate_profiles WHERE user_id = ?").get(request.auth.user.id);
  const existingCvAvailable = existing && existing.cv_path && fs.existsSync(existing.cv_path);
  const existingPhotoAvailable = existing && existing.photo_path && fs.existsSync(existing.photo_path);

  const normalizedReferences = Array.isArray(references) &&
    references.every((reference) => reference && typeof reference === "object" && !Array.isArray(reference))
    ? normalizeReferences(references)
    : null;
  if (phone.length < 5 || profession.length < 2 ||
      !cruiseShipJobTitles.has(profession) ||
      !experienceYearOptions.includes(experienceYears) ||
      !normalizedLanguages ||
      !qualificationOptions.includes(highestQualification) ||
      !nationalityOptions.includes(nationality) ||
      skills.length === 0 ||
      !["yes", "no"].includes(passportValid18Months) ||
      !["yes", "no"].includes(cruiseShipExperience) ||
      !["yes", "no"].includes(criminalRecord) ||
      !["yes", "no"].includes(visaDenied) ||
      !normalizedReferences || !validateReferences(normalizedReferences) ||
      !referenceConsent || (!cvFile && !existingCvAvailable) || (!photoFile && !existingPhotoAvailable)) {
    await Promise.all(uploadedFiles.map((file) => fs.promises.unlink(file.path).catch(() => {})));
    return response.status(400).json({ error: "Complete all profile fields, provide contact information for each reference, provide consent, and upload a CV and work-uniform photo." });
  }

  if (cvFile && !(await validCvSignature(cvFile))) {
    await Promise.all(uploadedFiles.map((file) => fs.promises.unlink(file.path).catch(() => {})));
    return response.status(400).json({ error: "The CV file content does not match its file type." });
  }

  if (photoFile && !(await validProfileImageSignature(photoFile))) {
    await Promise.all(uploadedFiles.map((file) => fs.promises.unlink(file.path).catch(() => {})));
    return response.status(400).json({ error: "Profile photos must be a valid JPG, PNG, or WEBP image no larger than 5 MB." });
  }

  const oldCv = existing && existing.cv_path;
  const oldPhoto = existing && existing.photo_path;
  const cvFilename = cvFile ? path.basename(cvFile.originalname).slice(0, 180) : null;
  const cvPath = cvFile ? cvFile.path : null;
  const photoFilename = photoFile ? path.basename(photoFile.originalname).slice(0, 180) : null;
  const photoPath = photoFile ? photoFile.path : null;
  const referencesJson = JSON.stringify(normalizedReferences);
  database.prepare(`
    INSERT INTO candidate_profiles
      (user_id, phone, interest, profession, experience_years, languages_json,
       highest_qualification, nationality, skills_json, passport_valid_18_months,
       cruise_ship_experience, criminal_record, visa_denied,
       references_json, reference_consent, cv_filename, cv_path,
       photo_filename, photo_path,
       reference_verification_json, verified, verified_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, '[false,false]', 0, NULL, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET
      phone = excluded.phone,
      interest = excluded.interest,
      profession = excluded.profession,
      experience_years = excluded.experience_years,
      languages_json = excluded.languages_json,
      highest_qualification = excluded.highest_qualification,
      nationality = excluded.nationality,
      skills_json = excluded.skills_json,
      passport_valid_18_months = excluded.passport_valid_18_months,
      cruise_ship_experience = excluded.cruise_ship_experience,
      criminal_record = excluded.criminal_record,
      visa_denied = excluded.visa_denied,
      references_json = excluded.references_json,
      reference_consent = 1,
      cv_filename = COALESCE(excluded.cv_filename, candidate_profiles.cv_filename),
      cv_path = COALESCE(excluded.cv_path, candidate_profiles.cv_path),
      photo_filename = COALESCE(excluded.photo_filename, candidate_profiles.photo_filename),
      photo_path = COALESCE(excluded.photo_path, candidate_profiles.photo_path),
      reference_verification_json = CASE WHEN candidate_profiles.references_json = excluded.references_json
        THEN candidate_profiles.reference_verification_json ELSE '[false,false]' END,
      verified = CASE WHEN candidate_profiles.references_json = excluded.references_json
        THEN candidate_profiles.verified ELSE 0 END,
      verified_at = CASE WHEN candidate_profiles.references_json = excluded.references_json
        THEN candidate_profiles.verified_at ELSE NULL END,
      interview_unlocked_at = CASE
        WHEN candidate_profiles.profession = excluded.profession OR candidate_profiles.interview_video_path IS NOT NULL
          THEN candidate_profiles.interview_unlocked_at
        ELSE NULL
      END,
      interview_profession = CASE
        WHEN candidate_profiles.profession = excluded.profession OR candidate_profiles.interview_video_path IS NOT NULL
          THEN candidate_profiles.interview_profession
        ELSE NULL
      END,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    request.auth.user.id,
    phone,
    interest || "Cruise ship opportunities",
    profession,
    experienceYears,
    JSON.stringify(normalizedLanguages),
    highestQualification,
    nationality,
    JSON.stringify(skills),
    passportValid18Months === "yes" ? 1 : 0,
    cruiseShipExperience === "yes" ? 1 : 0,
    criminalRecord === "yes" ? 1 : 0,
    visaDenied === "yes" ? 1 : 0,
    referencesJson,
    cvFilename,
    cvPath,
    photoFilename,
    photoPath
  );

  if (cvFile && oldCv && oldCv !== cvFile.path) await fs.promises.unlink(oldCv).catch(() => {});
  if (photoFile && oldPhoto && oldPhoto !== photoFile.path) await fs.promises.unlink(oldPhoto).catch(() => {});
  const emailNotificationSent = await notifyAdminOfProfileSave();
  response.json({
    profile: profileForUser(request.auth.user.id),
    emailNotificationSent
  });
}));

app.get("/api/profile/cv", requireAuthentication, requireCandidate, (request, response) => {
  const profile = database.prepare("SELECT cv_path, cv_filename FROM candidate_profiles WHERE user_id = ?")
    .get(request.auth.user.id);
  if (!profile || !profile.cv_path || !fs.existsSync(profile.cv_path)) {
    return response.status(404).json({ error: "No CV has been uploaded." });
  }
  response.setHeader("Cache-Control", "private, no-store");
  response.download(profile.cv_path, profile.cv_filename);
});

app.get("/api/profile/photo", requireAuthentication, requireCandidate, (request, response) => {
  const profile = database.prepare("SELECT photo_path, photo_filename FROM candidate_profiles WHERE user_id = ?")
    .get(request.auth.user.id);
  if (!profile || !profile.photo_path || !fs.existsSync(profile.photo_path)) {
    return response.status(404).json({ error: "No profile photo has been uploaded." });
  }
  response.setHeader("Cache-Control", "private, no-store");
  response.type(path.extname(profile.photo_filename).slice(1));
  response.sendFile(profile.photo_path);
});

app.get("/api/profile/interview", requireAuthentication, requireCandidate, (request, response) => {
  const profile = database.prepare(`
    SELECT interview_video_path, interview_video_content_type
    FROM candidate_profiles WHERE user_id = ?
  `).get(request.auth.user.id);
  if (!profile || !profile.interview_video_path || !fs.existsSync(profile.interview_video_path)) {
    return response.status(404).json({ error: "No mock interview has been saved." });
  }
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Content-Disposition", "inline");
  response.type(profile.interview_video_content_type || path.extname(profile.interview_video_path).slice(1));
  response.sendFile(profile.interview_video_path);
});

app.post("/api/profile/interview", requireCsrf, requireAuthentication, requireCandidate,
  interviewUpload.single("interviewVideo"), asyncRoute(async (request, response) => {
    const file = request.file;
    if (!file) return response.status(400).json({ error: "Record the mock interview before saving it." });
    let keepFile = false;
    try {
      if (request.body.consent !== "true") {
        return response.status(400).json({ error: "Consent is required to save and share the interview with approved employers." });
      }
      const profile = database.prepare(`
        SELECT verified, profession, interview_unlocked_at, interview_profession, interview_video_path
        FROM candidate_profiles WHERE user_id = ?
      `).get(request.auth.user.id);
      if (profile && profile.interview_video_path) {
        return response.json({ message: "Your mock interview has already been saved." });
      }
      if (!profile || !profile.verified || !profile.interview_unlocked_at ||
          profile.interview_profession !== profile.profession) {
        return response.status(403).json({ error: "The administrator must unlock your interview after verifying your references." });
      }
      if (!(await validInterviewVideoSignature(file))) {
        return response.status(400).json({ error: "The interview must be a valid WEBM or MP4 recording no larger than 30 MB." });
      }
      const completedAt = new Date().toISOString();
      const saved = database.prepare(`
        UPDATE candidate_profiles
        SET interview_video_filename = ?, interview_video_path = ?,
            interview_video_content_type = ?, interview_completed_at = ?,
            interview_consent_at = ?
        WHERE user_id = ? AND verified = 1 AND interview_unlocked_at IS NOT NULL
          AND interview_video_path IS NULL
      `).run(file.originalname, file.path, file.mimetype, completedAt, completedAt, request.auth.user.id);
      if (!saved.changes) return response.status(409).json({ error: "The interview could not be saved because its access changed. Refresh your profile and try again." });
      keepFile = true;
      response.json({ message: "Your mock interview has been saved to your profile." });
    } finally {
      if (!keepFile) {
        try {
          await fs.promises.unlink(file.path);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    }
  }));

app.get("/api/employer/candidates", requireAuthentication, requireApprovedEmployer, (request, response) => {
  const search = cleanText(request.query.search, 80).toLowerCase();
  const language = cleanText(request.query.language, 40);
  const cruiseShipExperience = request.query.cruiseShipExperience || "";
  const experienceYears = cleanText(request.query.experienceYears, 30);
  const profession = cleanText(request.query.profession, 120);
  const nationality = cleanText(request.query.nationality, 100);
  if (!["", "yes", "no"].includes(cruiseShipExperience) ||
      (experienceYears && !experienceYearOptions.includes(experienceYears)) ||
      (profession && !cruiseShipJobTitles.has(profession)) ||
      (nationality && !nationalityOptions.includes(nationality))) {
    return response.status(400).json({ error: "One or more candidate filters are invalid." });
  }
  const rows = database.prepare(`
    SELECT users.id, users.name, candidate_profiles.profession,
           candidate_profiles.experience_years,
           candidate_profiles.languages_json, candidate_profiles.nationality,
           candidate_profiles.cruise_ship_experience,
           candidate_profiles.skills_json, candidate_profiles.photo_path,
           candidate_profiles.interview_video_path
    FROM users JOIN candidate_profiles ON candidate_profiles.user_id = users.id
    WHERE users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
      AND candidate_profiles.verified = 1
    ORDER BY users.name COLLATE NOCASE
  `).all();
  const candidates = rows.map((row) => ({
    id: row.id,
    name: row.name,
    profession: row.profession || "",
    experienceYears: row.experience_years || "",
    languages: JSON.parse(row.languages_json || "[]"),
    nationality: row.nationality || "",
    cruiseShipExperience: row.cruise_ship_experience === null ? null : Boolean(row.cruise_ship_experience),
    skills: JSON.parse(row.skills_json || "[]"),
    photoAvailable: Boolean(row.photo_path && fs.existsSync(row.photo_path)),
    interviewAvailable: Boolean(row.interview_video_path && fs.existsSync(row.interview_video_path))
  })).filter((candidate) => !search ||
    candidate.name.toLowerCase().includes(search) ||
    candidate.profession.toLowerCase().includes(search) ||
    candidate.skills.some((skill) => skill.toLowerCase().includes(search)))
    .filter((candidate) => !language || candidate.languages.some((spoken) =>
      spoken.toLocaleLowerCase("en").includes(language.toLocaleLowerCase("en"))))
    .filter((candidate) => !cruiseShipExperience ||
      candidate.cruiseShipExperience === (cruiseShipExperience === "yes"))
    .filter((candidate) => !experienceYears || candidate.experienceYears === experienceYears)
    .filter((candidate) => !profession || candidate.profession === profession)
    .filter((candidate) => !nationality || candidate.nationality === nationality);
  response.json({ candidates });
});

app.get("/api/employer/candidates/:id", requireAuthentication, requireApprovedEmployer, (request, response) => {
  const candidateId = Number(request.params.id);
  if (!Number.isSafeInteger(candidateId) || candidateId < 1) return response.status(400).json({ error: "Invalid candidate." });
  const row = database.prepare(`
    SELECT users.id, users.name, users.email, candidate_profiles.phone,
           candidate_profiles.interest, candidate_profiles.profession,
           candidate_profiles.experience_years, candidate_profiles.languages_json,
           candidate_profiles.highest_qualification, candidate_profiles.nationality,
           candidate_profiles.cruise_ship_experience,
           candidate_profiles.skills_json, candidate_profiles.cv_filename,
           candidate_profiles.cv_path, candidate_profiles.photo_filename,
           candidate_profiles.photo_path, candidate_profiles.verified_at,
           candidate_profiles.updated_at, candidate_profiles.interview_profession,
           candidate_profiles.interview_video_path, candidate_profiles.interview_completed_at
    FROM users JOIN candidate_profiles ON candidate_profiles.user_id = users.id
    WHERE users.id = ? AND users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
      AND candidate_profiles.verified = 1
  `).get(candidateId);
  if (!row) return response.status(404).json({ error: "This verified candidate is not available to employers." });
  response.json({
    candidate: {
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.phone || "",
      interest: row.interest || "",
      profession: row.profession || "",
      experienceYears: row.experience_years || "",
      languages: JSON.parse(row.languages_json || "[]"),
      highestQualification: row.highest_qualification || "",
      nationality: row.nationality || "",
      cruiseShipExperience: row.cruise_ship_experience === null
        ? null
        : Boolean(row.cruise_ship_experience),
      skills: JSON.parse(row.skills_json || "[]"),
      cvFilename: row.cv_path && fs.existsSync(row.cv_path) ? row.cv_filename : "",
      photoAvailable: Boolean(row.photo_path && fs.existsSync(row.photo_path)),
      interviewAvailable: Boolean(row.interview_video_path && fs.existsSync(row.interview_video_path)),
      interviewProfession: row.interview_profession || row.profession || "",
      interviewCompletedAt: row.interview_completed_at,
      verifiedAt: row.verified_at,
      updatedAt: row.updated_at
    }
  });
});

app.get("/api/employer/candidates/:id/cv", requireAuthentication, requireApprovedEmployer, (request, response) => {
  const candidateId = Number(request.params.id);
  if (!Number.isSafeInteger(candidateId) || candidateId < 1) return response.status(400).json({ error: "Invalid candidate." });
  const cv = database.prepare(`
    SELECT candidate_profiles.cv_path
    FROM users JOIN candidate_profiles ON candidate_profiles.user_id = users.id
    WHERE users.id = ? AND users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
      AND candidate_profiles.verified = 1
  `).get(candidateId);
  if (!cv || !cv.cv_path || !fs.existsSync(cv.cv_path)) return response.status(404).json({ error: "No CV is available." });
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Content-Disposition", "inline");
  response.sendFile(cv.cv_path);
});

app.get("/api/employer/candidates/:id/interview", requireAuthentication, requireApprovedEmployer, (request, response) => {
  const candidateId = Number(request.params.id);
  if (!Number.isSafeInteger(candidateId) || candidateId < 1) return response.status(400).json({ error: "Invalid candidate." });
  const interview = database.prepare(`
    SELECT candidate_profiles.interview_video_path, candidate_profiles.interview_video_content_type
    FROM users JOIN candidate_profiles ON candidate_profiles.user_id = users.id
    WHERE users.id = ? AND users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
      AND candidate_profiles.verified = 1
  `).get(candidateId);
  if (!interview || !interview.interview_video_path || !fs.existsSync(interview.interview_video_path)) {
    return response.status(404).json({ error: "No mock interview is available." });
  }
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Content-Disposition", "inline");
  response.type(interview.interview_video_content_type || path.extname(interview.interview_video_path).slice(1));
  response.sendFile(interview.interview_video_path);
});

app.get("/api/employer/candidates/:id/photo", requireAuthentication, requireApprovedEmployer, (request, response) => {
  const candidateId = Number(request.params.id);
  if (!Number.isSafeInteger(candidateId) || candidateId < 1) return response.status(400).json({ error: "Invalid candidate." });
  const photo = database.prepare(`
    SELECT candidate_profiles.photo_path, candidate_profiles.photo_filename
    FROM users JOIN candidate_profiles ON candidate_profiles.user_id = users.id
    WHERE users.id = ? AND users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
      AND candidate_profiles.verified = 1
  `).get(candidateId);
  if (!photo || !photo.photo_path || !fs.existsSync(photo.photo_path)) return response.status(404).json({ error: "No profile photo is available." });
  response.setHeader("Cache-Control", "private, no-store");
  response.type(path.extname(photo.photo_filename).slice(1));
  response.sendFile(photo.photo_path);
});

app.get("/api/admin/candidates", requireAuthentication, (request, response) => {
  if (request.auth.user.role !== "admin") return response.status(403).json({ error: "Administrator access is required." });
  const rows = database.prepare(`
    SELECT users.id, users.name, users.email, candidate_profiles.phone,
           candidate_profiles.interest, candidate_profiles.profession,
           candidate_profiles.experience_years, candidate_profiles.languages_json,
           candidate_profiles.highest_qualification, candidate_profiles.nationality,
           candidate_profiles.skills_json,
           candidate_profiles.has_passport,
           candidate_profiles.passport_valid_18_months,
           candidate_profiles.cruise_ship_experience,
           candidate_profiles.criminal_record, candidate_profiles.visa_denied,
           candidate_profiles.references_json,
           candidate_profiles.reference_verification_json,
           candidate_profiles.updated_at, candidate_profiles.cv_filename,
           candidate_profiles.cv_path, candidate_profiles.photo_filename,
           candidate_profiles.photo_path, candidate_profiles.verified,
           candidate_profiles.interview_unlocked_at, candidate_profiles.interview_profession,
           candidate_profiles.interview_video_path, candidate_profiles.interview_completed_at
    FROM users JOIN candidate_profiles ON candidate_profiles.user_id = users.id
    WHERE users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
      AND candidate_profiles.reference_consent = 1
    ORDER BY candidate_profiles.updated_at ASC
  `).all();
  const candidates = rows.map((row) => {
    const verification = JSON.parse(row.reference_verification_json);
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.phone || "",
      interest: row.interest || "",
      profession: row.profession || "",
      experienceYears: row.experience_years || "",
      languages: JSON.parse(row.languages_json || "[]"),
      highestQualification: row.highest_qualification || "",
      nationality: row.nationality || "",
      skills: JSON.parse(row.skills_json || "[]"),
      hasPassport: row.has_passport === null ? null : Boolean(row.has_passport),
      passportValid18Months: row.passport_valid_18_months === null
        ? null
        : Boolean(row.passport_valid_18_months),
      cruiseShipExperience: row.cruise_ship_experience === null
        ? null
        : Boolean(row.cruise_ship_experience),
      criminalRecord: row.criminal_record === null ? null : Boolean(row.criminal_record),
      visaDenied: row.visa_denied === null ? null : Boolean(row.visa_denied),
      references: JSON.parse(row.references_json).map((reference, index) => ({
        ...reference,
        verified: Boolean(verification[index])
      })),
      verified: Boolean(row.verified),
      interviewUnlockedAt: row.interview_unlocked_at,
      interviewProfession: row.interview_profession || "",
      interviewVideoAvailable: Boolean(row.interview_video_path && fs.existsSync(row.interview_video_path)),
      interviewCompletedAt: row.interview_completed_at,
      updatedAt: row.updated_at,
      cvFilename: row.cv_path && fs.existsSync(row.cv_path) ? row.cv_filename : "",
      photoFilename: row.photo_path && fs.existsSync(row.photo_path) ? row.photo_filename : ""
    };
  });
  response.json({
    candidates,
    pendingReferenceCount: candidates.reduce((total, candidate) =>
      total + candidate.references.filter((reference) => !reference.verified).length, 0)
  });
});

app.get("/api/admin/employers", requireAuthentication, (request, response) => {
  if (request.auth.user.role !== "admin") return response.status(403).json({ error: "Administrator access is required." });
  const employers = database.prepare(`
    SELECT users.id, users.name, users.email, employer_accounts.organization,
           employer_accounts.approved, employer_accounts.created_at
    FROM employer_accounts JOIN users ON users.id = employer_accounts.user_id
    ORDER BY employer_accounts.approved ASC, employer_accounts.created_at ASC
  `).all().map((employer) => ({
    id: employer.id,
    name: employer.name,
    email: employer.email,
    organization: employer.organization,
    approved: Boolean(employer.approved),
    createdAt: employer.created_at
  }));
  response.json({ employers });
});

app.patch("/api/admin/employers/:id/approval", requireCsrf, requireAuthentication, (request, response) => {
  if (request.auth.user.role !== "admin") return response.status(403).json({ error: "Administrator access is required." });
  const employerId = Number(request.params.id);
  if (!Number.isSafeInteger(employerId) || employerId < 1) return response.status(400).json({ error: "Invalid employer." });
  if (typeof request.body.approved !== "boolean") return response.status(400).json({ error: "Choose whether to approve or revoke this employer." });
  const result = database.prepare("UPDATE employer_accounts SET approved = ? WHERE user_id = ?")
    .run(request.body.approved ? 1 : 0, employerId);
  if (!result.changes) return response.status(404).json({ error: "Employer account not found." });
  if (!request.body.approved) database.prepare("DELETE FROM sessions WHERE user_id = ?").run(employerId);
  response.json({
    message: request.body.approved ? "Employer access approved." : "Employer access revoked.",
    approved: request.body.approved
  });
});

app.get("/api/admin/candidates/:id/cv", requireAuthentication, (request, response) => {
  if (request.auth.user.role !== "admin") return response.status(403).json({ error: "Administrator access is required." });
  const candidateId = Number(request.params.id);
  if (!Number.isSafeInteger(candidateId) || candidateId < 1) return response.status(400).json({ error: "Invalid candidate." });
  const cv = database.prepare(`
    SELECT candidate_profiles.cv_path, candidate_profiles.cv_filename
    FROM candidate_profiles JOIN users ON users.id = candidate_profiles.user_id
    WHERE candidate_profiles.user_id = ? AND users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
      AND candidate_profiles.reference_consent = 1
  `).get(candidateId);
  if (!cv || !cv.cv_path || !fs.existsSync(cv.cv_path)) return response.status(404).json({ error: "No CV has been uploaded." });
  response.setHeader("Cache-Control", "private, no-store");
  response.download(cv.cv_path, cv.cv_filename);
});

app.get("/api/admin/candidates/:id/photo", requireAuthentication, (request, response) => {
  if (request.auth.user.role !== "admin") return response.status(403).json({ error: "Administrator access is required." });
  const candidateId = Number(request.params.id);
  if (!Number.isSafeInteger(candidateId) || candidateId < 1) return response.status(400).json({ error: "Invalid candidate." });
  const photo = database.prepare(`
    SELECT candidate_profiles.photo_path, candidate_profiles.photo_filename
    FROM candidate_profiles JOIN users ON users.id = candidate_profiles.user_id
    WHERE candidate_profiles.user_id = ? AND users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
      AND candidate_profiles.reference_consent = 1
  `).get(candidateId);
  if (!photo || !photo.photo_path || !fs.existsSync(photo.photo_path)) return response.status(404).json({ error: "No profile photo has been uploaded." });
  response.setHeader("Cache-Control", "private, no-store");
  response.type(path.extname(photo.photo_filename).slice(1));
  response.sendFile(photo.photo_path);
});

app.post("/api/admin/candidates/:id/references/:referenceIndex/verify", requireCsrf, requireAuthentication, (request, response) => {
  if (request.auth.user.role !== "admin") return response.status(403).json({ error: "Administrator access is required." });
  if (request.body.confirmed !== true) return response.status(400).json({ error: "Confirm that you contacted and verified this reference." });
  const candidateId = Number(request.params.id);
  const referenceIndex = Number(request.params.referenceIndex);
  if (!Number.isSafeInteger(candidateId) || candidateId < 1) return response.status(400).json({ error: "Invalid candidate." });
  if (!Number.isInteger(referenceIndex) || referenceIndex < 0 || referenceIndex > 1) {
    return response.status(400).json({ error: "Invalid reference." });
  }

  const profile = database.prepare(`
    SELECT candidate_profiles.references_json, candidate_profiles.reference_verification_json,
           candidate_profiles.reference_consent
    FROM candidate_profiles JOIN users ON users.id = candidate_profiles.user_id
    WHERE candidate_profiles.user_id = ? AND users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
  `).get(candidateId);
  if (!profile || !profile.reference_consent || !validateReferencesForAdmin(JSON.parse(profile.references_json))) {
    return response.status(400).json({ error: "This candidate has not provided complete, contactable references." });
  }
  const verification = JSON.parse(profile.reference_verification_json);
  verification[referenceIndex] = true;
  const candidateVerified = verification.length === 2 && verification.every(Boolean);
  database.prepare(`
    UPDATE candidate_profiles
    SET reference_verification_json = ?, verified = ?, verified_at = ?
    WHERE user_id = ?
  `).run(
    JSON.stringify(verification),
    candidateVerified ? 1 : 0,
    candidateVerified ? new Date().toISOString() : null,
    candidateId
  );
  response.json({
    message: candidateVerified ? "Both references are verified." : "This reference is verified. One reference check remains.",
    verified: candidateVerified
  });
});

app.post("/api/admin/candidates/:id/interview/unlock", requireCsrf, requireAuthentication, asyncRoute(async (request, response) => {
  if (request.auth.user.role !== "admin") return response.status(403).json({ error: "Administrator access is required." });
  const candidateId = Number(request.params.id);
  if (!Number.isSafeInteger(candidateId) || candidateId < 1) return response.status(400).json({ error: "Invalid candidate." });
  const profile = database.prepare(`
    SELECT users.name, users.email, candidate_profiles.verified,
           candidate_profiles.profession, candidate_profiles.interview_unlocked_at,
           candidate_profiles.interview_video_path
    FROM candidate_profiles JOIN users ON users.id = candidate_profiles.user_id
    WHERE candidate_profiles.user_id = ? AND users.role = 'candidate'
      AND NOT EXISTS (SELECT 1 FROM employer_accounts WHERE user_id = users.id)
  `).get(candidateId);
  if (!profile || !profile.verified) {
    return response.status(400).json({ error: "Verify both references before unlocking the mock interview." });
  }
  if (!profile.profession) return response.status(400).json({ error: "The candidate must choose a profession before the interview can be unlocked." });
  if (profile.interview_video_path) return response.status(409).json({ error: "This candidate has already submitted their one-time mock interview." });
  let unlockedAt = profile.interview_unlocked_at;
  if (!unlockedAt) {
    unlockedAt = new Date().toISOString();
    const result = database.prepare(`
      UPDATE candidate_profiles
      SET interview_unlocked_at = ?, interview_profession = ?
      WHERE user_id = ? AND verified = 1 AND interview_unlocked_at IS NULL
        AND interview_video_path IS NULL
    `).run(unlockedAt, profile.profession, candidateId);
    if (!result.changes) return response.status(409).json({ error: "The interview could not be unlocked because the candidate profile changed. Refresh the dashboard." });
  }
  const emailNotificationSent = await sendCandidateInterviewInvitation(profile.email, profile.name);
  response.json({
    message: emailNotificationSent
      ? "Mock interview is unlocked and the candidate invitation was emailed."
      : "Mock interview is unlocked, but the invitation email could not be sent. Check the SMTP settings; you can resend the invitation after fixing them.",
    emailNotificationSent,
    unlockedAt
  });
}));

app.get("/", (_request, response) => {
  response.sendFile(path.join(publicDirectory, "index.html"));
});

app.get("/image.jpg", (_request, response) => {
  response.sendFile(path.join(publicDirectory, "image.jpg"));
});

app.get("/index.html", (_request, response) => {
  response.sendFile(path.join(publicDirectory, "index.html"));
});

app.get("/login", (_request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.sendFile(path.join(publicDirectory, "index.html"));
});

app.get("/candidate", (request, response) => {
  const session = getSession(request);
  if (!session) return response.redirect("/login?next=%2Fcandidate#account");
  if (session.role !== "candidate") {
    return response.redirect(session.role === "admin" ? "/admin" : "/employer");
  }
  response.setHeader("Cache-Control", "no-store");
  response.sendFile(path.join(publicDirectory, "candidate.html"));
});

app.get("/interview", (request, response) => {
  const session = getSession(request);
  if (!session) return response.redirect("/login?next=%2Finterview#account");
  if (session.role !== "candidate") {
    return response.redirect(session.role === "admin" ? "/admin" : "/employer");
  }
  response.setHeader("Cache-Control", "no-store");
  response.sendFile(path.join(publicDirectory, "interview.html"));
});

app.get("/admin", (request, response) => {
  const session = getSession(request);
  if (!session) return response.redirect("/?next=%2Fadmin#account");
  if (session.role !== "admin") {
    return response.redirect(session.role === "employer" ? "/employer" : "/");
  }
  response.setHeader("Cache-Control", "no-store");
  response.sendFile(path.join(publicDirectory, "admin.html"));
});

app.get("/employer", (request, response) => {
  const session = getSession(request);
  if (!session) return response.redirect("/?next=%2Femployer#account");
  if (session.role !== "employer" || session.employer_approved !== 1) {
    return response.redirect(session.role === "admin" ? "/admin" : "/");
  }
  response.setHeader("Cache-Control", "no-store");
  response.sendFile(path.join(publicDirectory, "employer.html"));
});

app.get("/portal.js", (_request, response) => {
  response.sendFile(path.join(publicDirectory, "portal.js"));
});

app.get("/admin.js", (_request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.sendFile(path.join(publicDirectory, "admin.js"));
});

app.get("/employer.js", (_request, response) => {
  response.sendFile(path.join(publicDirectory, "employer.js"));
});

app.get("/candidate.js", (_request, response) => {
  response.sendFile(path.join(publicDirectory, "candidate.js"));
});

app.get("/interview.js", (_request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.sendFile(path.join(publicDirectory, "interview.js"));
});

app.get("/interview-questions.js", (_request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.sendFile(path.join(publicDirectory, "interview-questions.js"));
});

app.use("/api", (_request, response) => {
  response.status(404).json({ error: "API endpoint not found." });
});

app.use((error, _request, response, _next) => {
  if (error.type === "entity.parse.failed") {
    return response.status(400).json({ error: "Request body must contain valid JSON." });
  }
  if (error.type === "entity.too.large") {
    return response.status(413).json({ error: "Request body is too large." });
  }
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    return response.status(413).json({ error: "CV files must be 10 MB or smaller; profile photos must be 5 MB or smaller." });
  }
  if (error.message === "Upload a PDF, DOC, or DOCX CV.") {
    return response.status(400).json({ error: error.message });
  }
  if (error.message === "Upload a JPG, PNG, or WEBP profile photo.") {
    return response.status(400).json({ error: error.message });
  }
  console.error(error);
  response.status(500).json({ error: "The request could not be completed. Please try again." });
});

async function configureAdmin() {
  const email = cleanText(process.env.ADMIN_EMAIL, 254).toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email && !password) {
    console.warn("Admin verification is disabled. Configure ADMIN_EMAIL and ADMIN_PASSWORD to create an administrator account.");
    return;
  }
  if (!validateEmail(email) || email === "admin@example.com" || typeof password !== "string" ||
      password.length < 16 || password.length > 128 || password.toLowerCase().includes("replace-with")) {
    throw new Error("Set a valid ADMIN_EMAIL and an ADMIN_PASSWORD between 16 and 128 characters.");
  }
  const passwordHash = await hashPassword(password);
  const existing = database.prepare("SELECT id, role FROM users WHERE email = ?").get(email);
  if (existing) {
    if (existing.role !== "admin" || process.env.RESET_ADMIN_PASSWORD === "1") {
      database.prepare("UPDATE users SET role = 'admin', password_salt = ?, password_hash = ? WHERE id = ?")
        .run(passwordHash.salt, passwordHash.hash, existing.id);
      database.prepare("DELETE FROM sessions WHERE user_id = ?").run(existing.id);
    }
  } else {
    database.prepare("INSERT INTO users (name, email, password_salt, password_hash, role) VALUES (?, ?, ?, ?, 'admin')")
      .run("Talent Vault Admin", email, passwordHash.salt, passwordHash.hash);
  }
  console.log(`Administrator account ready for ${email}`);
}

async function start() {
  await configureAdmin();
  await dummyHashPromise;
  app.listen(port, () => {
    console.log(`Talent Vault is running at http://localhost:${port}`);
  });
}

start().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
