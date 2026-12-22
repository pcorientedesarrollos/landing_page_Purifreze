import { test, expect, Page } from '@playwright/test';
import { SERVICIO, SESION, TARJETA, simularBackend, simularOpenpay, vigenciaFutura } from '../portal-fixtures';

/**
 * El cliente al que no se le pudo cobrar el mes: la pantalla le ofrece pagarlo por
 * link. Cuándo toca lo decide el servidor; aquí sólo se prueba lo que ve.
 */

const RECHAZO = 'Nuestro procesador de pagos rechazó esta tarjeta por seguridad.';
const SIN_COBRAR = `${RECHAZO} No se cobró tu mensualidad de este mes. Págala aquí:`;
const LINK = {
  url: 'https://purifreze.mx/pagar/trlink1',
  openpayChargeId: 'trlink1',
  monto: 2320,
  whatsapp: { enviado: true, terminacion: '4683', pedirTelefono: false },
};

async function intentarTarjeta(page: Page, linkPago: unknown, suscrito = false): Promise<void> {
  await simularOpenpay(page);
  await simularBackend(page);
  await page.route('**/portal/contratos', ruta =>
    ruta.fulfill({ json: { data: { ...SERVICIO, cobroProgramado: null, cobroVencido: true } } })
  );
  await page.route('**/portal/tarjeta', ruta =>
    ruta.fulfill(suscrito
      ? { json: { data: {
          marca: 'visa', ultimos4: '1111', cobroActivado: true, primerCobro: '2027-01-01', cobroVencido: false,
          monto: 2320, mesSinCobrar: SIN_COBRAR, linkPago,
        } } }
      : { status: 400, json: { message: RECHAZO, errorCode: 3005, linkPago } })
  );
  await page.addInitScript(
    sesion => sessionStorage.setItem('portal_purifreze_sesion', JSON.stringify(sesion)),
    { ...SESION, recienCanjeada: true }
  );
  await page.goto('/purifreze-suscripcion#/');

  await page.locator('[data-openpay-card="holder_name"]').fill(TARJETA.titular);
  await page.locator('[data-openpay-card="card_number"]').fill(TARJETA.numero);
  await page.locator('input[autocomplete="cc-exp"]').fill(vigenciaFutura());
  await page.locator('[data-openpay-card="cvv2"]').fill(TARJETA.cvv);
  await page.locator('input[type="checkbox"]').first().check({ force: true });
  await page.locator('[data-guia="registrar"]').click();
  await page.getByRole('dialog').getByRole('button').last().click();
  await expect(page.getByText(suscrito ? SIN_COBRAR : RECHAZO)).toBeVisible();
}

test('sin link del servidor no se ofrece pagar', async ({ page }) => {
  await intentarTarjeta(page, null);
  await expect(page.getByText('Paga tu mensualidad en línea')).toHaveCount(0);
});

test('no aceptaron su tarjeta: puede pagar el mes y se le pide otra', async ({ page }) => {
  await intentarTarjeta(page, LINK);
  const panel = page.locator('.pf-link-pago');
  await expect(panel).toContainText('Te enviamos un link de pago por WhatsApp al número terminado en 4683.');
  await expect(panel).toContainText('después registra otra tarjeta');
  await expect(panel.getByRole('link', { name: 'Pagar ahora $2,320.00' })).toHaveAttribute('href', LINK.url);
});

test('quedó suscrito y rechazaron el cobro del mes: lo dice y ofrece el link', async ({ page }, info) => {
  await intentarTarjeta(page, LINK, true);
  await expect(page.getByRole('heading', { name: 'Tu pago automático quedó activo' })).toBeVisible();
  await expect(page.getByText('1 de enero de 2027')).toBeVisible();
  const panel = page.locator('.pf-link-pago');
  await expect(panel.getByRole('link', { name: 'Pagar ahora $2,320.00' })).toHaveAttribute('href', LINK.url);
  await expect(panel).not.toContainText('registra otra tarjeta');
  await page.locator('.pf-tarjeta-final').screenshot({ path: info.outputPath('final.png') });
});

for (const suscrito of [false, true]) test(`sin celular registrado: lo pide y confirma el envío (${suscrito ? 'ya suscrito' : 'sin suscribir'})`, async ({ page }) => {
  await intentarTarjeta(page, { ...LINK, whatsapp: { enviado: false, terminacion: null, pedirTelefono: true } }, suscrito);
  let enviado: any = null;
  await page.route('**/portal/link-pago/telefono', ruta => {
    enviado = ruta.request().postDataJSON();
    return ruta.fulfill({ json: { data: { enviado: true, terminacion: '4321', pedirTelefono: false } } });
  });

  const panel = page.locator('.pf-link-pago');
  const enviar = panel.getByRole('button', { name: 'Enviar' });
  await panel.locator('input').fill('99976');
  await expect(enviar).toBeDisabled();
  await panel.locator('input').fill('999 765 4321');
  await enviar.click();

  await expect(panel).toContainText('al número terminado en 4321');
  await expect(panel.locator('input')).toHaveCount(0);
  expect(enviado).toEqual({ openpayChargeId: 'trlink1', telefono: '999 765 4321' });
});
