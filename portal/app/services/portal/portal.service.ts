import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, firstValueFrom } from 'rxjs';
import { environment } from '../../../enviroments/enviroment';

/** Un contrato como renglón del resumen: número, cuántos equipos y cuánto. */
export interface RenglonContrato {
  idContrato: number;
  equipos: number;
  /** Monto del contrato, IVA incluido. */
  monto: number;
  /** Sólo se usa cuando los contratos no comparten periodicidad. */
  periodicidad: string | null;
}

/**
 * Suscripción que Purifreze le programó al cliente en un día fijo del mes,
 * antes de que registre su tarjeta: "Se te cobrarán $monto el día diaCobro de
 * cada mes".
 *
 * `mensualidadVencida` es sólo un aviso: esa mensualidad NO se cobra a la
 * tarjeta.
 */
export interface CobroProgramado {
  /** Monto de cada mes, IVA incluido. */
  monto: number;
  /** Día del mes, 1-31; en meses más cortos, el último día. */
  diaCobro: number;
  /** YYYY-MM-DD del primer cargo a la tarjeta. */
  fechaPrimerCobro: string;
  mensualidadVencida: { fecha: string; monto: number } | null;
}

/**
 * El servicio del cliente: un solo cargo con sus contratos como renglones.
 *
 * Los importes vienen calculados del servidor. El monto del contrato incluye
 * IVA, así que el total es la suma de los renglones y la base se deriva de ahí.
 */
export interface ResumenServicio {
  descripcion: string;
  contratos: RenglonContrato[];
  periodicidad: string | null;
  openpay: { repeatEvery: number; repeatUnit: string } | null;
  subtotal: number;
  iva: number;
  total: number;
  tasaIva: number;
  /** Contratos que existen pero no pueden cobrarse. No se listan. */
  excluidos: number;
  /**
   * Por qué este cliente no puede quedar domiciliado, cuando no puede.
   *
   * Lo resuelve el servidor con la misma regla que aplica al registrar la
   * tarjeta, así que si viene con contenido el formulario no debe ofrecerse:
   * capturarla terminaría en un rechazo.
   */
  bloqueo: { code: string; titulo: string; message: string } | null;
  /**
   * YYYY-MM-DD del primer cargo. null cuando hay bloqueo.
   *
   * Se muestra ANTES de pedir la tarjeta: es lo que decide si el cliente sigue o
   * levanta el teléfono, sobre todo el que ya pagó el mes y teme el cobro doble.
   */
  primerCobro: string | null;
  /** Mes que salda ese cargo, 'YYYY-MM'. */
  fechaMensualidad: string | null;
  /** El día de esa mensualidad ya pasó: por eso el cargo es hoy. */
  cobroVencido: boolean;
  /**
   * null: sin día programado, rige la regla de siempre. Con programación,
   * `cobroVencido` es false y `fechaMensualidad` es la del primer ciclo.
   */
  cobroProgramado: CobroProgramado | null;
  /**
   * La tarjeta con la que ya se le cobra, cuando viene a reemplazarla. null:
   * viene a activar. `soloTarjeta`: registrar otra no cobra ni cambia el monto,
   * así que la pantalla sólo pide la tarjeta.
   */
  renovacion?: { marca: string | null; ultimos4: string | null; vence: string | null; soloTarjeta: boolean } | null;
}

/** A dónde se mandó el link de pago por WhatsApp. */
export interface WhatsappDelLink {
  enviado: boolean;
  /** Últimos 4 dígitos del celular. */
  terminacion: string | null;
  /** El cliente no tiene un celular registrado: hay que pedírselo. */
  pedirTelefono: boolean;
}

/** El link de la mensualidad que no se pudo cobrar a la tarjeta. */
export interface LinkTrasRechazo {
  url: string;
  openpayChargeId: string;
  monto: number;
  whatsapp: WhatsappDelLink;
}

export interface SesionPortal {
  token: string;
  expiraEnMinutos: number;
  cliente: { idCliente: number; nombre: string; correo: string };
}

/**
 * La sesión tal como se guarda, con la marca de dónde nació.
 *
 * Antes se guardaba el enlace que la originó, porque venía en la URL y se podían
 * comparar. Con el código eso ya no existe: quien abre la pantalla no trae
 * credencial. Lo que hay que poder distinguir ahora es si la sesión se canjeó
 * recién en /activar o quedó de una visita anterior, que es lo que decide si el
 * portal sigue solo o pregunta primero.
 */
interface SesionPortalGuardada extends SesionPortal {
  /** La puso /activar al canjear y la consume el portal al montar. */
  recienCanjeada?: boolean;
}

export interface ConfigOpenpay {
  merchantId: string;
  publicKey: string;
  sandbox: boolean;
}

export interface DatosTarjeta {
  card_number: string;
  holder_name: string;
  expiration_year: string;
  expiration_month: string;
  cvv2: string;
}

declare const OpenPay: any;

const OPENPAY_JS = 'https://js.openpay.mx/openpay.v1.min.js';
const OPENPAY_DATA_JS = 'https://js.openpay.mx/openpay-data.v1.min.js';
const JQUERY_JS = 'https://ajax.googleapis.com/ajax/libs/jquery/1.11.0/jquery.min.js';

const CLAVE_SESION = 'portal_purifreze_sesion';

/**
 * Servicio del portal público del cliente.
 *
 * Deliberadamente autónomo respecto de OpenpayService (el del admin): son dos
 * contextos distintos —uno lo usa un empleado autenticado con JWT, el otro un
 * cliente con un token de sesión temporal— y acoplarlos haría que un cambio en
 * el admin pudiera romper la pantalla de cara al cliente.
 */
@Injectable({ providedIn: 'root' })
export class PortalService {
  private API_URI = environment.API_URL;
  private http = inject(HttpClient);

  private librosCargados = false;
  private sesion: SesionPortalGuardada | null = null;

  // ─── Sesión ───────────────────────────────────────────────────────────────

  private get sesionGuardada(): SesionPortalGuardada | null {
    if (this.sesion) return this.sesion;
    try {
      const guardada = sessionStorage.getItem(CLAVE_SESION);
      if (guardada) this.sesion = JSON.parse(guardada) as SesionPortalGuardada;
    } catch {
      // sessionStorage puede fallar en modo privado; se sigue sin sesión.
    }
    return this.sesion;
  }

  get sesionActual(): SesionPortal | null {
    return this.sesionGuardada;
  }

  /**
   * ¿Esta sesión se canjeó recién, o estaba guardada de antes?
   *
   * Lo pregunta el portal al montar, y la respuesta decide si entra directo o
   * con el nombre del cliente a la vista. Consume la marca: de acá en adelante
   * la sesión ya no es de esta entrada.
   *
   * Sin esto, quien abra el portal en una pestaña donde alguien más dejó un
   * registro a medias continuaría como esa persona sin haberlo decidido. Antes
   * lo impedía comparar el enlace de la URL con el que originó la sesión; sin
   * enlace en la URL no hay nada que comparar.
   */
  consumirEntradaReciente(): boolean {
    const guardada = this.sesionGuardada;
    if (!guardada?.recienCanjeada) return false;
    this.guardarSesion(guardada, false);
    return true;
  }

  private guardarSesion(sesion: SesionPortal, recienCanjeada = true): void {
    const completa: SesionPortalGuardada = { ...sesion, recienCanjeada };
    this.sesion = completa;
    try {
      // sessionStorage y no localStorage: la sesión muere al cerrar la pestaña,
      // que es lo correcto para un dispositivo posiblemente compartido.
      sessionStorage.setItem(CLAVE_SESION, JSON.stringify(completa));
    } catch {
      // Sin persistencia la sesión vive solo en memoria. Aceptable.
    }
  }

  limpiarSesion(): void {
    this.sesion = null;
    try {
      sessionStorage.removeItem(CLAVE_SESION);
    } catch {
      /* nada que hacer */
    }
  }

  /**
   * Header propio en vez de Authorization.
   *
   * JwtInterceptorInterceptor pisa Authorization en TODAS las peticiones con el
   * JWT del admin, así que el token del portal nunca llegaría. X-Portal-Token
   * queda fuera de su alcance.
   */
  private get headers(): HttpHeaders {
    const token = this.sesionActual?.token ?? '';
    return new HttpHeaders({ 'X-Portal-Token': token });
  }

  // ─── API ──────────────────────────────────────────────────────────────────

  /**
   * Canjea por una sesión el código que el cliente tecleó en /activar.
   *
   * Sale del navegador del cliente a propósito: si lo hiciera el servidor de la
   * landing, todos los intentos llegarían al ERP con la misma IP y su límite
   * dejaría de distinguir a un cliente de quien prueba códigos.
   *
   * El código no se consume al canjearlo: muere cuando la tarjeta queda
   * registrada, para que quien cierre la pestaña por error pueda volver.
   */
  async canjearCodigo(codigo: string): Promise<SesionPortal> {
    const res: any = await firstValueFrom(
      this.http.post(`${this.API_URI}/portal/codigo/canjear`, { codigo })
    );
    const sesion = res?.data as SesionPortal;
    this.guardarSesion(sesion);
    return sesion;
  }

  contratos(): Observable<any> {
    return this.http.get(`${this.API_URI}/portal/contratos`, { headers: this.headers });
  }

  configOpenpay(): Observable<any> {
    return this.http.get(`${this.API_URI}/portal/config-openpay`, { headers: this.headers });
  }

  /**
   * `terminosVersion` no es informativo: el servidor rechaza el registro si no
   * coincide con la versión vigente del texto, y guarda cuál se aceptó. Un
   * navegador con la pantalla vieja abierta no puede registrar una tarjeta
   * declarando un consentimiento sobre un texto que ya cambió.
   */
  registrarTarjeta(
    tokenId: string,
    deviceSessionId: string,
    terminosVersion: string
  ): Observable<any> {
    return this.http.post(
      `${this.API_URI}/portal/tarjeta`,
      { tokenId, deviceSessionId, terminosVersion },
      { headers: this.headers }
    );
  }

  /** Guarda el celular del cliente que no tenía y le manda ahí el link de pago. */
  enviarLinkATelefono(openpayChargeId: string, telefono: string): Observable<{ data: WhatsappDelLink }> {
    return this.http.post<{ data: WhatsappDelLink }>(
      `${this.API_URI}/portal/link-pago/telefono`,
      { openpayChargeId, telefono },
      { headers: this.headers }
    );
  }

  cerrarSesion(): Observable<any> {
    return this.http.post(`${this.API_URI}/portal/cerrar-sesion`, {}, { headers: this.headers });
  }

  // ─── Openpay.js ───────────────────────────────────────────────────────────

  /** Carga Openpay.js e inicializa con las credenciales públicas del comercio. */
  async inicializarOpenpay(): Promise<ConfigOpenpay> {
    const res: any = await firstValueFrom(this.configOpenpay());
    const config = res?.data as ConfigOpenpay;

    if (!this.librosCargados) {
      if (!(window as any).jQuery) await this.cargarScript(JQUERY_JS);
      await this.cargarScript(OPENPAY_JS);
      await this.cargarScript(OPENPAY_DATA_JS);
      this.librosCargados = true;
    }
    OpenPay.setId(config.merchantId);
    OpenPay.setApiKey(config.publicKey);
    OpenPay.setSandboxMode(config.sandbox);
    return config;
  }

  generarDeviceSessionId(formId: string, campoOculto = 'deviceIdHiddenFieldName'): string {
    return OpenPay.deviceData.setup(formId, campoOculto);
  }

  /**
   * Tokeniza la tarjeta contra Openpay desde el navegador del cliente.
   * El número de tarjeta no pasa por el servidor de Purifreze en ningún momento.
   */
  tokenizar(datos: DatosTarjeta): Promise<string> {
    return new Promise((resolve, reject) => {
      OpenPay.token.create(
        datos,
        (respuesta: any) => resolve(respuesta.data.id),
        (respuesta: any) => {
          const desc =
            respuesta?.data?.description ?? respuesta?.message ?? 'No pudimos validar la tarjeta';
          const err: any = new Error(desc);
          err.errorCode = respuesta?.data?.error_code;
          reject(err);
        }
      );
    });
  }

  private cargarScript(src: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const existente = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
      if (existente) {
        if (existente.dataset['cargado'] === 'true') return resolve();
        existente.addEventListener('load', () => resolve());
        existente.addEventListener('error', () => reject(new Error(`No se pudo cargar ${src}`)));
        return;
      }
      const script = document.createElement('script');
      script.src = src;
      script.async = false;
      script.onload = () => {
        script.dataset['cargado'] = 'true';
        resolve();
      };
      script.onerror = () => reject(new Error(`No se pudo cargar ${src}`));
      document.head.appendChild(script);
    });
  }
}
