import { db } from "@/lib/db";
import { exigir } from "@/lib/auth";
import { lunesDeEstaSemana, bonoDe, siguienteMeta } from "@/lib/semana";
import { devengado, invalidarDevengado, esDomingo, INCENTIVO_DOMINGO } from "@/lib/finanzas";

const BASE = 0.10;        // comisión normal del caller
const PRIMERO = 0.12;     // caller que ganó el ranking la semana pasada
const PROCESADOR = 0.10;  // quien procesa el pago
const ENCARGADO = 0.10;   // jefe, sobre las ventas de su gente
const POR_VALIDADA = 10;  // soles fijos por cada venta validada, para caller y spamer

// Comisión de un conjunto de ventas. Si fue a cuenta de la empresa paga la MITAD de la tasa
// normal: el caller normal (10%) cobra 5%, y el caller campeón (12%) cobra 6%. Como solo el
// caller llega al 12%, los demás roles (siempre al 10%) se quedan en 5%.
const comisionar = (ventas: any[], tasaNormal: number) =>
  ventas.reduce((n, v) => n + (v.monto ?? 0) * (v.cuentaEmpresa ? tasaNormal / 2 : tasaNormal), 0);

/**
 * Liquidación semanal. Cada rol cobra distinto:
 *  - CALLER: 10% (12% si ganó el ranking) de lo que vendió + bono de escalón
 *  - PROCESADOR: 10% de las ventas que procesó
 *  - ENCARGADO: 10% de las ventas de la gente a su cargo
 *  - CARGADOR (spamer): bono de escalón por data subida
 */
export async function GET(req: Request) {
  try {
    const s = await exigir("ADMIN", "CARGADOR", "CALLER", "ENCARGADO", "PROCESADOR");
    const verTodos = new URL(req.url).searchParams.get("todos") === "1" && s.rol === "ADMIN";

    const desde = lunesDeEstaSemana();
    const anterior = new Date(desde); anterior.setDate(anterior.getDate() - 7);

    const [usuarios, ventas, prev, leadsSemana] = await Promise.all([
      db.usuario.findMany({ select: { id: true, nombre: true, usuario: true, rol: true, encargadoId: true, activo: true } }),
      db.llamada.findMany({
        where: { resultado: "ACEPTO", creadoEn: { gte: desde } },
        include: {
          caller: { select: { id: true, nombre: true } },
          procesador: { select: { id: true, nombre: true } },
          lead: { select: { nombre: true, dni: true, telefono: true, cargadoPorId: true, cargadoPor: { select: { nombre: true } } } },
        },
        orderBy: { creadoEn: "desc" },
      }),
      db.llamada.findMany({
        where: { resultado: "ACEPTO", anulada: false, creadoEn: { gte: anterior, lt: desde } },
        select: { callerId: true, creadoEn: true },
      }),
      db.lead.findMany({ where: { creadoEn: { gte: desde } }, select: { cargadoPorId: true } }),
    ]);

    // Campeón de la semana pasada: cobra 12% esta semana.
    const masFrecuente = (ids: string[]) => {
      const c = new Map<string, number>();
      ids.forEach((id) => c.set(id, (c.get(id) ?? 0) + 1));
      return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    };
    // Campeón caller de la semana pasada: SOLO cuenta lunes a sábado (el domingo no entra al ranking).
    const campeon = masFrecuente(prev.filter((l) => !esDomingo(l.creadoEn)).map((l) => l.callerId));
    // Los spamers ya no compiten por el 12%: siempre cobran su 10% base.

    const validas = ventas.filter((v) => !v.anulada);
    const fila = (v: any) => ({
      id: v.id, monto: v.monto ?? 0, referencia: v.referencia, validada: v.validada, anulada: v.anulada,
      creadoEn: v.creadoEn, caller: v.caller?.nombre, procesador: v.procesador?.nombre ?? "—",
      cliente: v.lead?.nombre, dni: v.lead?.dni, telefono: v.lead?.telefono, spamer: v.lead?.cargadoPor?.nombre ?? "—",
      cuentaEmpresa: !!v.cuentaEmpresa,
    });

    /** Arma la liquidación de una persona según su rol. */
    function armar(u: { id: string; nombre: string; rol: string }) {
      if (u.rol === "CALLER") {
        const mias = validas.filter((v) => v.callerId === u.id);
        const vendido = mias.reduce((n, v) => n + (v.monto ?? 0), 0);
        const tasa = campeon === u.id ? PRIMERO : BASE;
        const bono = bonoDe("CALLER", mias.length);
        const validadas = mias.filter((v) => v.validada).length;
        const fijo = validadas * POR_VALIDADA;
        // Incentivo domingo: 5% extra sobre lo vendido el domingo (solo caller).
        const vendidoDomingo = mias.filter((v) => esDomingo(v.creadoEn)).reduce((n, v) => n + (v.monto ?? 0), 0);
        const incentivo = vendidoDomingo * INCENTIVO_DOMINGO;
        return {
          id: u.id, nombre: u.nombre, rol: u.rol, concepto: "Comisión + S/ 10 por venta validada",
          operaciones: mias.length, base: vendido, tasa, comision: comisionar(mias, tasa), bono, incentivo,
          validadas, fijo, porValidada: POR_VALIDADA,
          total: comisionar(mias, tasa) + bono + fijo + incentivo, siguiente: siguienteMeta("CALLER", mias.length),
          pendientes: mias.filter((v) => !v.validada).length,
          anuladas: ventas.filter((v) => v.callerId === u.id && v.anulada).length,
          detalle: ventas.filter((v) => v.callerId === u.id).map(fila),
        };
      }
      if (u.rol === "PROCESADOR") {
        const mias = validas.filter((v) => v.procesadorId === u.id);
        const base = mias.reduce((n, v) => n + (v.monto ?? 0), 0);
        return {
          id: u.id, nombre: u.nombre, rol: u.rol, concepto: "10% de las ventas que procesaste",
          operaciones: mias.length, base, tasa: PROCESADOR, comision: comisionar(mias, PROCESADOR), bono: 0,
          validadas: mias.filter((v) => v.validada).length, fijo: 0,
          total: comisionar(mias, PROCESADOR), siguiente: null,
          pendientes: mias.filter((v) => !v.validada).length, anuladas: 0,
          detalle: ventas.filter((v) => v.procesadorId === u.id).map(fila),
        };
      }
      if (u.rol === "ENCARGADO") {
        const equipo = usuarios.filter((x) => x.encargadoId === u.id);
        const ids = new Set(equipo.map((x) => x.id));
        // Cuenta la venta si la cerró un caller suyo o si la data la subió un spamer suyo.
        const mias = validas.filter((v) => ids.has(v.callerId) || (v.lead?.cargadoPorId && ids.has(v.lead.cargadoPorId)));
        const base = mias.reduce((n, v) => n + (v.monto ?? 0), 0);
        return {
          id: u.id, nombre: u.nombre, rol: u.rol, concepto: "10% de las ventas de tu equipo",
          operaciones: mias.length, base, tasa: ENCARGADO, comision: comisionar(mias, ENCARGADO), bono: 0,
          validadas: mias.filter((v) => v.validada).length, fijo: 0,
          total: comisionar(mias, ENCARGADO), siguiente: null,
          pendientes: mias.filter((v) => !v.validada).length, anuladas: 0,
          equipo: equipo.map((x) => ({ id: x.id, nombre: x.nombre, rol: x.rol })),
          detalle: mias.map(fila),
        };
      }
      // Spamer: 10% de las ventas que salieron de su data (12% si ganó el ranking) + bono por escalón.
      const subidas = leadsSemana.filter((l) => l.cargadoPorId === u.id).length;
      const generadas = validas.filter((v) => v.lead?.cargadoPorId === u.id);
      const base = generadas.reduce((n, v) => n + (v.monto ?? 0), 0);
      const tasa = BASE; // los spamers ya no tienen competencia por el 12%
      const bono = bonoDe("CARGADOR", subidas);
      const validadas = generadas.filter((v) => v.validada).length;
      const fijo = validadas * POR_VALIDADA;
      return {
        id: u.id, nombre: u.nombre, rol: u.rol, concepto: "Comisión + S/ 10 por venta validada + bono por subir",
        operaciones: subidas, base, tasa, comision: comisionar(generadas, tasa), bono,
        validadas, fijo, porValidada: POR_VALIDADA,
        total: comisionar(generadas, tasa) + bono + fijo, siguiente: siguienteMeta("CARGADOR", subidas),
        pendientes: generadas.filter((v) => !v.validada).length, anuladas: 0,
        ventasGeneradas: generadas.length,
        detalle: generadas.map(fila),
      };
    }

    if (verTodos) {
      const filas = usuarios.filter((u) => u.rol !== "ADMIN" && u.activo).map((u) => armar(u as any));
      return Response.json({
        desde, filas,
        totales: {
          vendido: validas.reduce((n, v) => n + (v.monto ?? 0), 0),
          ventas: validas.length,
          aPagar: filas.reduce((n, f) => n + f.total, 0),
          comisiones: filas.reduce((n, f) => n + f.comision, 0),
          bonos: filas.reduce((n, f) => n + f.bono, 0),
          fijos: filas.reduce((n, f) => n + (f.fijo ?? 0), 0),
          sinValidar: validas.filter((v) => !v.validada).length,
        },
        ventas: ventas.map(fila),
      });
    }

    const yo = usuarios.find((u) => u.id === s.id)!;
    // Historial de semanas pasadas de este trabajador (mismas reglas que finanzas del admin).
    let historial: { semana: string; ganado: number }[] = [];
    try {
      const { filas } = await devengado();
      historial = (filas.find((f: any) => f.id === s.id)?.semanas ?? []);
    } catch {}
    return Response.json({ desde, mio: armar(yo as any), historial });
  } catch (e) {
    if (e instanceof Response) return e;
    return Response.json({ error: String((e as any)?.message ?? e) }, { status: 500 });
  }
}

/** El admin valida, anula o corrige el monto de una venta. */
export async function PATCH(req: Request) {
  try {
    const s = await exigir("ADMIN");
    const { id, validada, anulada, monto, procesadorId, referencia, cuentaEmpresa } = await req.json();
    const data: any = { revisadoPor: s.usuario, revisadoEn: new Date() };
    if (validada !== undefined) data.validada = !!validada;
    if (anulada !== undefined) data.anulada = !!anulada;
    if (monto !== undefined && Number.isFinite(Number(monto))) data.monto = Number(monto);
    if (procesadorId !== undefined) data.procesadorId = procesadorId || null;
    if (referencia !== undefined) data.referencia = referencia || null;
    if (cuentaEmpresa !== undefined) data.cuentaEmpresa = !!cuentaEmpresa;

    await db.llamada.update({ where: { id: Number(id) }, data });
    invalidarDevengado(); // cambió una venta: recalcular en el próximo pedido
    await db.auditoria.create({
      data: { usuario: s.usuario, rol: s.rol, accion: "Venta revisada", detalle: `Llamada ${id}: ${JSON.stringify({ validada, anulada, monto })}` },
    });
    return Response.json({ ok: true });
  } catch (e) {
    if (e instanceof Response) return e;
    return Response.json({ error: String((e as any)?.message ?? e) }, { status: 500 });
  }
}
