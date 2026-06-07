/**
 * Example: a complete REST API for a "tasks" resource, demonstrating routing,
 * body parsing, schema validation, JWT auth, rate limiting, structured logging,
 * CORS, security headers and centralized error handling.
 *
 *   npm run example:rest
 *   curl -s localhost:3000/api/health
 *   TOKEN=$(curl -s -XPOST localhost:3000/api/login -H 'content-type: application/json' \
 *           -d '{"username":"admin","password":"secret"}' | jq -r .token)
 *   curl -s localhost:3000/api/tasks -H "authorization: Bearer $TOKEN"
 */
import {
  createServer,
  requestLogger,
  json,
  cors,
  securityHeaders,
  rateLimit,
  bearerAuth,
  requireAuth,
  validate,
  errorHandler,
  signJwt,
  HttpError,
  Router,
  v,
} from "../src/index.js";

const JWT_SECRET = process.env.JWT_SECRET ?? "dev-secret-change-me";

// ---- in-memory data layer ----------------------------------------------
interface Task {
  id: number;
  title: string;
  done: boolean;
  priority: "low" | "medium" | "high";
  createdAt: string;
}
const tasks = new Map<number, Task>();
let nextId = 1;
function seed(title: string, priority: Task["priority"]) {
  const id = nextId++;
  tasks.set(id, { id, title, done: false, priority, createdAt: new Date().toISOString() });
}
seed("Write the HTTP parser", "high");
seed("Implement WebSockets", "medium");

// ---- validation schemas -------------------------------------------------
const taskInput = v.object({
  title: v.string().trim().min(1).max(200),
  priority: v.enum("low", "medium", "high").default("medium"),
  done: v.boolean().default(false),
});
const listQuery = v.object({
  done: v.boolean().optional(),
  priority: v.enum("low", "medium", "high").optional(),
});

// ---- app ----------------------------------------------------------------
const app = createServer({ log: { level: "info" } });

app.use(requestLogger());
app.use(securityHeaders());
app.use(cors({ origin: true, credentials: true }));
app.use(json());
app.use(rateLimit({ windowMs: 60_000, max: 120 }));

app.onError(errorHandler({ exposeStack: process.env.NODE_ENV !== "production" }));

// Public auth endpoint: issue a JWT for valid credentials.
app.post("/api/login", (req, res) => {
  const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
  if (username !== "admin" || password !== "secret") {
    throw HttpError.unauthorized("Invalid username or password");
  }
  const token = signJwt({ sub: username, roles: ["admin"] }, JWT_SECRET, { expiresIn: 3600 });
  res.json({ token, expiresIn: 3600 });
});

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

// Protected resource router, mounted under /api/tasks.
const taskRouter = new Router();
taskRouter.use(bearerAuth({ secret: JWT_SECRET }), requireAuth());

taskRouter.get("/", validate({ query: listQuery }), (req, res) => {
  const q = req.query as { done?: boolean; priority?: string };
  let list = [...tasks.values()];
  if (q.done !== undefined) list = list.filter((t) => t.done === q.done);
  if (q.priority) list = list.filter((t) => t.priority === q.priority);
  res.json({ data: list, count: list.length });
});

taskRouter.get("/:id", (req, res) => {
  const task = tasks.get(Number(req.params.id));
  if (!task) throw HttpError.notFound(`Task ${req.params.id} not found`);
  res.json(task);
});

taskRouter.post("/", validate({ body: taskInput }), (req, res) => {
  const input = req.body as { title: string; priority: Task["priority"]; done: boolean };
  const task: Task = { id: nextId++, createdAt: new Date().toISOString(), ...input };
  tasks.set(task.id, task);
  res.status(201).set("Location", `/api/tasks/${task.id}`).json(task);
});

taskRouter.patch("/:id", (req, res) => {
  const task = tasks.get(Number(req.params.id));
  if (!task) throw HttpError.notFound(`Task ${req.params.id} not found`);
  Object.assign(task, req.body as Partial<Task>, { id: task.id });
  res.json(task);
});

taskRouter.delete("/:id", (req, res) => {
  if (!tasks.delete(Number(req.params.id))) {
    throw HttpError.notFound(`Task ${req.params.id} not found`);
  }
  res.status(204).end();
});

app.use("/api/tasks", taskRouter);

app.enableGracefulShutdown();
const port = Number(process.env.PORT ?? 3000);
await app.listen(port);
console.log(`REST API ready → http://localhost:${port}/api/health`);
