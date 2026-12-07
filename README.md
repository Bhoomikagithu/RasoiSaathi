# 🍲 Rasoi Saathi (रसोई साथी)

**A Voice-First, Rule-Aware AI Kitchen Co-Worker for Indian Households**

Rasoi Saathi bridges the daily communication gap between busy household owners and domestic cooks. Built with **Google ADK (Agent Development Kit)**, **Gemini Live API on Vertex AI**, **FastAPI**, **Next.js**, and **Firebase**, it lets cooks interact naturally in Hindi/regional dialects over hands-free voice while enforcing household dietary rules, automating meal approvals, and managing smart pantry restocks.

**Live Link:** [Rasoi Saathi Web App](https://rasoi-saathi-sooty.vercel.app)

## 💡 Problem & Solution

Every day in Indian homes, kitchen coordination breaks down as owners get interrupted mid-work to decide menus, track expenses and order groceries, while cooks with busy hands in the kitchen-struggle to manage changing family preferences and request missing items on time. Rasoi Saathi ("Bas bolo, ho jayega") solves this as a multilingual, voice-first AI kitchen co-worker powered by the Gemini Live API. Owners simply speak their meal plans and temporary preferences once-such as "Plan sandwich for Monday’s breakfast and paneer chapati for dinner" or "Keep spice low for tomorrow’s dinner as Mom is visiting" and Gemini structures them into persistent rules in Cloud Firestore. When the cook begins her shift and asks "Aaj khane mein kya banana hai, aur koi khaas niyam hai?", Rasoi Saathi adapts to whatever language cook speaks, delivers the planned menu and rule reminders hands-free, and lets cook request low ingredients like "Tamatar khatam ho gaye hain", one-tap owner approval and effortless expense tracking.

Under the hood, the prototype is built with a Next.js web application streaming real-time bidirectional audio through a Python FastAPI WebSocket gateway on **Google Cloud Run(Currently on Vercel)** to Gemini Live and Gemini Flash. Using the Google Agent Development Kit (ADK), we **isolated Owner and Cook** agents with role-scoped Firestore tools and engineered production reliability guardrails-including silence-gated audio capture, deterministic meal-slot and rule validation, and post-tool language locks-to prevent hallucinations in noisy kitchens, while also extending to Gemini Enterprise so B2B kitchens like hostels and PGs can manage rules and daily spend in plain language.

---

## ✨ Key Features

### 1. 🎙️ Adaptive Hands-Free Voice Agent (Gemini Live API)
* **Bidirectional Streaming & Barge-In:** Cooks speak naturally in Hindi or regional dialects and can interrupt the agent mid-sentence (`BARGE_IN`) while chopping or cooking.
* **Noise-Floor Adaptive VAD:** Client-side Voice Activity Detection calibrates ambient kitchen noise (pressure cookers, exhaust fans, mixers) and streams PCM audio only during active speech.
* **Zero-Timeout Standby & Auto-Wake:** Pauses upstream Vertex AI audio streaming during quiet prep periods (`standby`) to save tokens and automatically resumes (`resumed`) when speech or an owner update occurs—eliminating manual restarts.

### 2. 🛡️ Programmatic Household Rule Guard
* **Zero-Hallucination Enforcement:** Dietary rules (e.g., *"No egg on Tue/Thu"*, *"Low oil for Dad"*, *"Jain food on Purnima"*) are evaluated in Python against real server-computed dates (`Asia/Kolkata`) before any meal is saved or proposed.
* **Multi-Agent Routing:** Specialized ADK sub-agents handle **Rules**, **Menu Planning**, **Step-by-Step Recipes**, and **Procurement** under role-isolated coordinators (`live_kitchen_coordinator` for Owners, `live_cook_coordinator` for Cooks).

### 3. 🔄 Dynamic Cook Proposal → Owner Approval Loop
* **Unset Menu Resolution:** When an owner hasn't set today's menu, the cook can propose a dish via voice.
* **1-Tap Owner Action Card:** After passing the Rule Guard, the owner receives a real-time notification to **Approve**, **Set a Preferred Dish**, or **Ask the Cook to Wait** (with a custom note).
* **Live Voice Relay:** The owner's decision updates Firestore in real time and is spoken aloud to the cook immediately by the voice agent.

### 4. 🛒 Smart Pantry & Quick-Commerce Integration
* **Voice-Triggered Restocks:** Cooks report missing ingredients during prep; the agent creates a verified grocery approval request without fabricating prices.
* **Spend Caps & 1-Tap Checkout:** Owners enforce daily/weekly spend limits and launch pre-filled searches directly into **Blinkit**, **Zepto**, or **Swiggy Instamart**.

### 5. 🔐 Multi-Household & Role-Based Security
* **Phone OTP Authentication:** Powered by Firebase Auth with SHA-256 phone hashing and 4-digit HMAC invite verification codes for pairing cooks to households.
* **Strict Firestore Security Rules:** Role-verified access (`owner` vs. `cook`) across household profiles, rules, meals, approvals, and live call states.

---

## 🏗️ System Architecture

```text
┌─────────────────────────────┐         ┌──────────────────────────────────────┐
│   Next.js 15 Frontend       │         │   FastAPI + Google ADK Backend       │
│   (Owner & Cook Mobile UI)  │         │   (Python 3.11+ / WebSockets)        │
│                             │         │                                      │
│ • Adaptive VAD & WakeLock   │◄──WSS──►│ • Role-Isolated Live Runners         │
│ • Owner Meal Approval Card  │◄──REST─►│ • Adaptive Standby & Auto-Rehydrate  │
│ • Smart Pantry & Spend Caps │         │ • Programmatic Rule Guard            │
└──────────────┬──────────────┘         └──────────────────┬───────────────────┘
               │                                           │
               │ Real-time onSnapshot                      │ Vertex AI & Admin SDK
               ▼                                           ▼
┌─────────────────────────────┐         ┌──────────────────────────────────────┐
│   Firebase Platform         │         │   Google Cloud Vertex AI             │
│                             │         │                                      │
│ • Cloud Firestore (State)   │         │ • Gemini Live API (Native Audio)     │
│ • Firebase Phone Auth (OTP) │         │ • Gemini Flash (Structured Parsing)  │
│ • Firestore Security Rules  │         │ • Application Default Credentials    │
└─────────────────────────────┘         └──────────────────────────────────────┘
```

---

## 📂 Project Structure

```text
RasoiSaathi/
├── Agent/
│   ├── ai_config.py          # Vertex AI client & deterministic model configuration
│   ├── live_agent.py         # Owner & Cook Gemini Live coordinators (ADK)
│   └── text_agents.py        # Rules, Menu, Recipe & Procurement sub-agents
├── backend/
│   ├── auth_service.py       # Firebase token verification, invites & role guards
│   ├── main.py               # FastAPI REST endpoints & adaptive live WebSocket loop
│   ├── requirements.txt      # Python backend dependencies
│   └── tests/                # Pytest unit & integration suites
├── Database/
│   ├── firestore_tools.py    # Grounded ADK tools (rules, menu, pantry, household switch)
│   └── meal_approvals.py     # Transactional cook proposal & owner approval workflow
├── frontend/
│   ├── src/
│   │   ├── app/
│   │   │   ├── api/          # Next.js server routes (parse-instruction, suggest-menu, resolve-image)
│   │   │   └── page.tsx      # Unified Owner & Cook responsive web application
│   │   ├── components/
│   │   │   ├── OwnerMealApprovals.tsx  # Real-time 1-tap meal approval banner
│   │   │   ├── DynamicFoodImage.tsx    # Dynamic dish visual resolver
│   │   │   └── RasoiLogo.tsx           # Brand mark component
│   │   └── lib/
│   │       ├── useLiveVoiceCall.ts     # Adaptive VAD, barge-in, WakeLock & auto-reconnect hook
│   │       ├── firebase.ts             # Firebase client SDK initialization
│   │       ├── serverAuth.ts           # Next.js API route auth middleware
│   │       └── adkUrl.ts               # Dynamic backend URL resolver (local & Codespaces)
│   └── package.json
├── firebase.json             # Firebase Firestore rules config
└── firestore.rules           # Role-based Firestore security rules
```

---

## 🚀 Getting Started

### Prerequisites
* **Python 3.11+** and **Node.js 20+**
* A **Google Cloud Project** with **Vertex AI API** enabled and **Application Default Credentials (ADC)** configured
* A **Firebase Project** with **Phone Authentication** and **Cloud Firestore** enabled

---

### 1. Google Cloud & Firebase Setup

1. **Authenticate Vertex AI locally (no static API keys required):**
   ```bash
   gcloud auth application-default login
   gcloud config set project YOUR_GCP_PROJECT_ID
   gcloud auth application-default set-quota-project YOUR_GCP_PROJECT_ID
   gcloud services enable ://googleapis.com
   ```

2. **Deploy Firestore Security Rules:**
   ```bash
   firebase deploy --only firestore:rules --project YOUR_FIREBASE_PROJECT_ID
   ```
   *(Ensure your deployment domain—e.g., `localhost` or `*.app.github.dev`—is added under **Firebase Console → Authentication → Settings → Authorized domains**).*

---

### 2. Environment Variables

#### Root `.env` (Backend & ADK Agents)
Copy `.env.example` to `.env` and configure:
```env
GOOGLE_GENAI_USE_VERTEXAI=true
GOOGLE_CLOUD_PROJECT=YOUR_GCP_PROJECT_ID
GOOGLE_CLOUD_LOCATION=us-central1
FIREBASE_PROJECT_ID=YOUR_FIREBASE_PROJECT_ID
INVITE_CODE_SECRET=replace-with-strong-random-secret
ALLOWED_ORIGINS=http://localhost:3000
```

#### `frontend/.env.local` (Next.js App)
Copy `frontend/env.local.example` to `frontend/.env.local` and configure:
```env
NEXT_PUBLIC_API_URL=http://127.0.0.1:8000
ADK_BACKEND_URL=http://127.0.0.1:8000
NEXT_PUBLIC_FIREBASE_API_KEY=your-firebase-web-api-key
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=://firebaseapp.com
NEXT_PUBLIC_FIREBASE_PROJECT_ID=YOUR_FIREBASE_PROJECT_ID
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=your-project.firebasestorage.app
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=your-sender-id
NEXT_PUBLIC_FIREBASE_APP_ID=your-app-id
```

---

### 3. Run Locally

#### Start the FastAPI + ADK Backend
```bash
python -m venv .venv
source .venv/bin/activate
pip install -r backend/requirements.txt
uvicorn backend.main:app --host 0.0.0.0 --port 8000 --reload
```

#### Start the Next.js Frontend
```bash
cd frontend
npm install
npm run dev
```
Open `http://localhost:3000` in your browser.

---

## 🧪 Running Tests & Quality Checks

* **Backend Tests (`pytest`):**
  ```bash
  pytest backend/tests
  ```
* **Frontend Type-Check & Production Build:**
  ```bash
  cd frontend
  npm run build
  ```

---

## 📱 User Workflows

### Owner Flow
1. Sign in via **Phone OTP** and create a household profile (Owner name, Cook name, preferred quick-commerce app, and daily/weekly spend caps).
2. Add dietary & schedule rules (e.g., *"No egg on Tue/Thu"* — parsed automatically into structured rules).
3. Invite your cook by phone number and share the **4-digit verification code**.
4. Approve cook meal proposals or grocery requests in 1 tap from the **Home**, **Today**, or **Pantry** tabs.

### Cook Flow
1. Sign in via **Phone OTP** and accept the household invite using the 4-digit code.
2. Start a hands-free voice session on the **Agent** tab.
3. Ask *"Aaj kya banana hai?"*—if the menu is unset, propose a dish, get instant rule verification, and hear the owner's decision spoken aloud as soon as they approve.

---

## 📄 License

This project is licensed under the **Apache License 2.0** - see the [LICENSE](LICENSE) file for details.
