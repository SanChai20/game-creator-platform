// Traducción al español of web/src/legal-text.ts. A faithful translation, section by section and sentence by sentence:
// change it whenever the English text changes, and keep the same sections, paragraphs, lists and table rows
// (tests/legal-i18n.mjs checks the shape and the numbers). The English text prevails if the two differ.
import type { LegalDoc, LegalVars, Section } from '../legal-text.ts';

export function legalText(doc: LegalDoc, v: LegalVars): Section[] {
  const { brand, op, state, address, support, legal, cut, openCut, skillPct, hours, minutes, limitN, limitDays, chatDays, payoutMin, holdDays, payoutCountries, payoutCurrencies, agent, agentPhone, dmcaReg } = v;
  const minGbp = `£${Number.isInteger(payoutMin) ? payoutMin : payoutMin.toFixed(2)}`, hold = `${holdDays} día${holdDays === 1 ? '' : 's'}`;
  const window = hours % 24 === 0 ? `${hours / 24} día${hours === 24 ? '' : 's'} (${hours} horas)` : `${hours} horas`;
  const share = 100 - cut, openShare = 100 - openCut, skillShare = 100 - skillPct;

  switch (doc) {
    case 'terms': return [
      { h: '1. Quiénes somos y qué cubren estos Términos', body: [
        `Estos Términos del servicio rigen el uso que usted hace de ${brand}, incluidos su sitio web, sus aplicaciones instaladas, su reproductor de juegos, su consola para creadores, sus herramientas de publicación, sus API y las funciones relacionadas (el "Servicio"). ${brand} es operado por ${op}, una sociedad de responsabilidad limitada de ${state}, en los Estados Unidos ("${brand}", "nosotros"). Al crear una cuenta o usar el Servicio, usted acepta estos Términos. Si actúa en nombre de una organización, confirma que puede obligarla.`,
        `Las compras se rigen además por las Condiciones de compra digital y la Política de reembolsos. Los creadores que venden en ${brand} aceptan también el Acuerdo de distribución para creadores y la Política de ganancias y pagos a creadores. La Política de contenido y uso aceptable se aplica a todos. La Política de privacidad explica cómo tratamos la información personal. Las leyes imperativas de protección del consumidor del lugar donde usted reside prevalecen sobre cualquier disposición de estos documentos que las contradiga.`,
      ] },
      { h: '2. Cuentas y límites de edad', body: [
        'Debe tener al menos 13 años para usar el Servicio, o más si la ley del lugar donde reside establece una edad mínima superior. Si no ha alcanzado la mayoría de edad en el lugar donde reside, uno de sus padres o su tutor debe aceptar estos Términos en su nombre. Los juegos clasificados como 18+ solo pueden abrirlos usuarios de 18 años o más.',
        'Los creadores que publican o venden juegos deben tener al menos 18 años (o la mayoría de edad del lugar donde residen), o actuar en nombre de una persona jurídica que los haya autorizado.',
        'Proporcione datos de cuenta exactos, mantenga segura su forma de iniciar sesión e infórmenos de inmediato si cree que otra persona está usando su cuenta. Usted es responsable de lo que hagan con su cuenta usted y las herramientas y los agentes de IA que autorice. Un agente automatizado no puede aceptar un contrato en su nombre salvo que usted le haya otorgado realmente esa facultad. No venda, alquile ni transfiera cuentas.',
      ] },
      { h: '3. Qué es el Servicio', body: [
        `${brand} distribuye juegos creados de forma independiente de dos tipos: juegos web que se ejecutan en un navegador y juegos que se ejecutan en el emulador propio de ${brand}. Cada ficha indica de qué tipo es un juego. Los creadores conservan su propiedad intelectual y nos conceden el derecho a distribuir sus juegos. En cada compra realizada a través del proceso de pago de ${brand}, ${op} es el vendedor y el comerciante registrado (merchant of record): celebramos con usted el contrato de compra, cobramos el pago, entregamos el juego y nos encargamos de la atención al cliente, los reembolsos y las disputas de pago. El creador que figura en una ficha es el desarrollador del juego, no el vendedor.`,
        `No somos un banco, un monedero, un servicio de depósito en garantía (escrow) ni un servicio de transferencia de dinero. ${brand} no tiene un saldo de valor almacenado que los jugadores puedan recargar, retirar o enviar a otras personas, y no ofrece propinas, donaciones, micromecenazgo ni pagos entre usuarios. Un regalo es un juego comprado para un amigo concreto, no una tarjeta regalo, un crédito ni un valor almacenado. Los objetos virtuales, la moneda del juego, las puntuaciones y el progreso no tienen valor monetario, no pueden cambiarse por dinero ni intercambiarse y no son de su propiedad.`,
        'Los juegos se ejecutan en el navegador, en nuestras aplicaciones instaladas o en nuestro propio emulador, según indique cada ficha. Cada ficha indica qué dispositivos, conexión y cuenta necesita un juego. No prometemos el juego sin conexión ni la compatibilidad con dispositivos que una ficha no mencione.',
      ] },
      { h: '4. Licencias y propiedad intelectual', body: [
        'Le concedemos un derecho limitado, personal, no exclusivo e intransferible a usar el Servicio y los juegos a los que tenga acceso, para su finalidad prevista. Comprar un juego le otorga una licencia para jugarlo, no la propiedad del juego. No revenda el acceso, no redistribuya juegos, no eluda las protecciones técnicas ni extraiga recursos protegidos, salvo cuando la ley lo permita a pesar de esta restricción.',
        `Usted conserva los derechos sobre lo que crea o sube: juegos, archivos, fichas, capturas de pantalla, reseñas y su nombre visible. Usted concede a ${op} una licencia mundial, no exclusiva y libre de regalías para alojar, almacenar, copiar, ejecutar, verificar, analizar, mostrar y transmitir ese material en la medida necesaria para operar, proteger y promocionar el Servicio. La distribución comercial de los juegos se rige por el Acuerdo de distribución para creadores. La licencia dura mientras el material esté en el Servicio y, después, para las copias de seguridad y para los jugadores que ya compraron un juego.`,
      ] },
      { h: '5. Uso aceptable', body: [
        'Cumpla la Política de contenido y uso aceptable. No haga trampas, no aproveche errores, no ataque ni sobrecargue el Servicio, no extraiga sus datos de forma automatizada (scraping), no acceda a cuentas o datos que no sean suyos, no suba malware, no infrinja derechos, no acose a otras personas, no cometa fraude, no abuse de los pagos o reembolsos ni eluda los controles de edad, región, verificación o seguridad. El acceso automatizado solo se permite a través de nuestras interfaces documentadas y dentro de sus límites. No use bots para manipular valoraciones, clasificaciones, tablas de puntuaciones, ventas o ganancias de creadores.',
      ] },
      { h: '6. Cambios en el Servicio, suspensión y terminación', body: [
        'Podemos actualizar funciones, corregir defectos y poner fin a funciones gratuitas o experimentales. No usaremos esto para quitarle juegos que haya comprado; si el acceso continuado resulta imposible, ofreceremos los remedios que exija la ley, como un reembolso.',
        'Puede dejar de usar el Servicio y eliminar su cuenta en cualquier momento. Podemos suspender o cerrar una cuenta, o retirar contenido, en caso de incumplimiento grave de estos Términos, conducta ilícita, fraude, riesgo de seguridad o cuando la ley lo exija. Cuando podamos, le diremos el motivo y cómo apelar. Cerrar una cuenta no anula los reembolsos válidos, los importes que debemos a los creadores ni los derechos legales. Algunos registros deben conservarse con fines fiscales, legales, de prevención del fraude y de resolución de disputas.',
      ] },
      { h: '7. Servicios de terceros', body: [
        `El Servicio depende de proveedores externos para el alojamiento, el procesamiento de pagos y los pagos a creadores; la Política de privacidad indica cuáles son. Sus propios términos se aplican a sus servicios. Seguimos siendo responsables de nuestras propias obligaciones con usted. Un enlace a otro sitio, o un juego que se comunique con otro sitio, no constituye un respaldo.`,
      ] },
      { h: '8. Dónde está disponible el Servicio', body: [
        `${brand} se gestiona desde los Estados Unidos. No puede usar el Servicio si se encuentra, reside habitualmente o tiene la nacionalidad de un país o región sujeto a sanciones integrales o al que nuestro proveedor de pagos no da servicio, que hoy son Cuba, Irán, Corea del Norte y Siria, y las regiones ucranianas de Crimea, Donetsk y Luhansk, o si figura en una lista de sanciones o de partes restringidas de los Estados Unidos, el Reino Unido, la Unión Europea o las Naciones Unidas (como la Entity List y la Denied Persons List del Departamento de Comercio de los Estados Unidos), o es propiedad de alguien que figure en ella o está controlado por esa persona, y no puede usarlo para tratar con esas personas. Podemos limitar por país las compras, las funciones de pago o los pagos a creadores cuando lo exijan la ley, las sanciones o nuestros proveedores de pagos y de pagos a creadores; cuando se aplique un límite, se lo indicaremos antes de que pague o configure sus pagos. No use datos falsos, la cuenta de otra persona ni herramientas de red para eludir estos límites.`,
        `Las compras de pago están abiertas en todas partes, dentro de lo que permiten el primer párrafo de esta sección y la ley. Los creadores pueden cobrar si residen en: ${payoutCountries}. Abrimos o cerramos países de cobro según lo permitan nuestro proveedor de pagos a creadores y la ley; esta lista muestra siempre dónde pagamos hoy.`,
      ] },
      { h: '9. Garantías y responsabilidad', body: [
        'En la medida en que la ley lo permita, las funciones gratuitas y experimentales se ofrecen según disponibilidad, sin garantías implícitas más allá de las que no pueden excluirse. No prometemos que el Servicio funcione sin interrupciones ni que todos los juegos estén libres de errores. Nada de lo aquí dispuesto excluye las garantías legales sobre la calidad o la conformidad del contenido digital que usted compra, ni los remedios a los que no se puede renunciar.',
        `En la medida en que la ley lo permita, ninguna de las partes es responsable de pérdidas indirectas o consecuentes que no fueran razonablemente previsibles. Para los usuarios empresariales, nuestra responsabilidad total en cualquier período de 12 meses se limita a la mayor de estas cantidades: GBP 100 o lo que usted nos haya pagado por el servicio afectado en ese período, salvo los importes que debamos, los reembolsos que exija la ley y la responsabilidad que no pueda limitarse. Nada de lo dispuesto en estos Términos limita la responsabilidad por fraude, dolo, o muerte o lesiones personales causadas por negligencia.`,
      ] },
      { h: '10. Cambios, ley aplicable y disputas', body: [
        'Publicaremos la fecha de entrada en vigor de cada versión y avisaremos con antelación razonable antes de que entren en vigor cambios importantes. Los cambios se aplican hacia el futuro: no reducen lo que los creadores ya han ganado ni lo que usted ya ha comprado. Si no acepta un cambio, puede dejar de usar los servicios afectados.',
        `Estos Términos se rigen por las leyes de ${state} y la legislación federal aplicable de los Estados Unidos, pero usted conserva las protecciones imperativas al consumidor del país donde reside. Escriba primero a ${support} para que podamos intentar resolver el problema. Las disputas entre empresas se someten a los tribunales competentes de ${state}, salvo que la ley exija otra cosa. Los consumidores conservan su acceso a los tribunales locales, a las autoridades de consumo y a la resolución alternativa de disputas. No imponemos arbitraje obligatorio ni renuncia a acciones colectivas.`,
        `Si una disposición no es exigible, el resto sigue aplicándose. No ejercer un derecho no supone renunciar a él. Usted no puede ceder su cuenta ni estos Términos sin nuestro permiso. Solo podemos transferir el Servicio a un sucesor si se preservan sus derechos. Contacto: ${support} · ${op}, ${address}.`,
      ] },
    ];

    case 'purchases': return [
      { h: '1. Quién le vende', body: [
        `Todo lo que compra a través del proceso de pago de ${brand} lo vende ${op}: juegos, juegos comprados como regalo, habilidades de construcción y licencias de creador. Obtenemos licencias de los juegos de sus creadores y le concedemos el acceso en nuestro propio nombre. El creador que aparece en una ficha es el desarrollador, no un comerciante distinto. ${op} es responsable de procesar su pedido, entregar lo que compró, la atención al cliente, los reembolsos, las disputas de pago y los impuestos sobre la transacción de los que es legalmente responsable. Nuestro proveedor de pagos procesa el pago; no es el vendedor.`,
        'Cada ficha describe el juego, los dispositivos compatibles, si necesita conexión o cuenta y otras condiciones importantes. Léalas antes de comprar. Su pedido queda confirmado cuando el pago se completa y mostramos una confirmación; volver a nuestro sitio desde la página de pago no constituye por sí solo una confirmación. Algunos métodos de pago tardan más en confirmarse. Podemos rechazar o cancelar un pedido antes de confirmarlo cuando el pago parezca fraudulento o no autorizado, cuando la ley o las sanciones no permitan la venta, o cuando el artículo no se ofrezca donde usted se encuentra. Si no podemos entregar un pedido pagado, o lo cancelamos después de cobrarlo, lo reembolsamos íntegramente. Si el emisor de la tarjeta informa más tarde de que un pago puede ser fraudulento, podemos reembolsarlo íntegramente, lo que pone fin al acceso derivado de esa compra.',
      ] },
      { h: '2. Precios, monedas y comisiones de pago', body: [
        `Los precios en ${brand} se fijan en libras esterlinas (GBP). Cuando está disponible, el proceso de pago le permite pagar en su moneda local. El tipo de cambio lo fija nuestro proveedor de pagos e incluye su cargo de conversión, por lo que el importe local puede diferir de una conversión al tipo de mercado; ese cargo es del proveedor y no forma parte de nuestro precio.`,
        `Antes de pagar, verá el importe total y la moneda del cargo, incluidos los impuestos y cargos que debamos indicar. Puede pagar en libras cuando el proceso de pago ofrezca esa opción. Su banco o el emisor de su tarjeta pueden cobrar sus propias comisiones según sus propias condiciones; no forman parte de nuestro precio. Las monedas y los métodos de pago disponibles dependen de la compra y de dónde se encuentre usted.`,
        'Su pedido, su precio y cualquier reembolso se registran en GBP por los importes confirmados en el pago. Cambiar de proveedor de pagos nunca cambia lo que usted ya compró.',
      ] },
      { h: '3. Impuestos, descuentos y errores', body: [
        `Cuando estemos registrados u obligados a recaudar el impuesto sobre las ventas, el IVA o el GST en su ubicación, lo calculamos en el proceso de pago y se lo mostramos antes de pagar. Cuando un precio se muestra con impuestos incluidos, el impuesto forma parte de ese precio y figura en su recibo. Los descuentos, rebajas y cupones se rigen por las condiciones indicadas junto a ellos, como sus fechas, los artículos a los que se aplican y cuántas veces pueden usarse. No tienen valor monetario, no pueden canjearse, venderse ni transferirse, y terminan en la fecha indicada. Podemos anular un código obtenido o usado en contra de sus condiciones o de estos Términos. Podemos corregir un error evidente de precio o técnico antes de aceptar un pedido. Nunca aumentamos el importe de un cargo confirmado sin volver a preguntarle.`,
      ] },
      { h: '4. Qué obtiene', body: [
        'La compra de un juego le otorga la licencia descrita en los Términos del servicio y en la ficha, vinculada a su cuenta. No es la propiedad del código ni de los recursos del juego. Las pruebas gratuitas, cuando se ofrecen, le permiten probar parte de un juego antes de comprarlo, con los límites indicados en la página del juego; el tiempo de prueba no genera una licencia de pago. Que un creador retire un juego de la venta no se lo quita a quienes lo compraron. Si por motivos legales, de seguridad o técnicos un juego deja de estar disponible, se lo comunicaremos cuando sea posible y ofreceremos los remedios que exija la ley.',
        'Un juego comprado como regalo pasa a su amigo en el momento en que usted paga. Los regalos solo pueden enviarse entre amigos, son siempre un juego concreto y nunca una tarjeta regalo, un crédito ni un valor almacenado. Una habilidad de construcción es una guía escrita sobre cómo se creó un juego, nunca código fuente, y se muestra completa en el momento en que usted paga. Una licencia de creador permite a su titular publicar juegos durante el período indicado al comprarla.',
      ] },
      { h: '5. El derecho de desistimiento', body: [
        'Cuando la ley le concede un plazo para desistir de una compra en línea (en la UE y el Reino Unido, normalmente 14 días), usted conserva ese derecho salvo que se aplique una excepción legal. Los juegos, los regalos y las habilidades de construcción son contenido digital que se suministra de inmediato: antes de pagar, usted marca una casilla independiente en la que solicita el acceso inmediato y confirma que entiende que, en consecuencia, pierde el derecho de desistimiento. Esa casilla nunca está marcada de antemano, y aceptar estos Términos no equivale a esa solicitud. Para los juegos, nuestra propia Política de reembolsos sigue aplicándose.',
      ] },
      { h: '6. Asistencia y reembolsos', body: [
        `Escriba a ${support} o use Compras y reembolsos en su cuenta. Como vendedor, nos encargamos nosotros mismos de los reembolsos y las disputas de pago. Los reembolsos se abonan en el método de pago original y en la moneda de pago original, mediante el proceso de reembolso de nuestro proveedor de pagos. Un cambio posterior en los tipos de cambio no modifica el importe de su compra original. Consulte la Política de reembolsos.`,
      ] },
    ];

    case 'refunds': return [
      { h: '1. Reembolsar un juego usted mismo', body: [
        `Los juegos de ${brand} los vende ${op}, que se encarga de los reembolsos. Puede solicitar el reembolso de un juego sin intervención del equipo de soporte si se cumplen todos estos requisitos:`,
        { list: [
          `lo compró hace menos de ${window},`,
          `lo ha jugado menos de ${minutes} minutos en total, incluida la prueba gratuita, y`,
          'no ha reembolsado este juego antes: un juego reembolsado una vez y comprado de nuevo no puede reembolsarse otra vez.',
        ] },
        `Con la sesión iniciada, pulse Reembolsar en la página del juego o en Compras y reembolsos. No hace falta indicar un motivo. ${brand} comprueba estas reglas por sí mismo: cuando una compra no las cumple, el botón Reembolsar aparece desactivado en gris y los motivos se muestran a su lado. El tiempo de juego lo mide ${brand}, no el juego: cada sesión cuenta desde el momento en que empieza hasta la última vez que la página que muestra el juego se comunicó con nosotros, lo que hace cada 30 segundos mientras el juego está abierto.`,
        `Si se aprueba el reembolso, solicitaremos a nuestro proveedor de pagos la devolución del importe íntegro que pagó, al método de pago y en la moneda originales cuando sea posible. El reembolso puede seguir pendiente mientras el proveedor lo procesa. Cuando se completa un reembolso total, termina el acceso correspondiente a esa compra; un reembolso parcial mantiene su acceso. Su banco puede tardar más en abonarlo. No deducimos comisiones de pago del reembolso. Si el reembolso falla o no lo recibe, contacte con ${support}.`,
      ] },
      { h: '2. Reembolsos que revisamos', body: [
        ...(limitN > 0 ? [`Para que los reembolsos sean justos, una cuenta que reembolsa ${limitN} juegos en ${limitDays} días pierde los reembolsos automáticos. A partir de entonces, sus reembolsos son solicitudes que revisa ${brand}.`] : []),
        `La solicitud también requiere revisión si ${brand} no puede comprobar cuánto tiempo jugó. Evaluamos la solicitud según la fecha en que la presentó y le comunicamos la decisión por correo electrónico. Conserva el acceso mientras revisamos su solicitud. Para casos excepcionales o para ejercer sus derechos legales, contacte con ${support}.`,
      ] },
      { h: '3. Juegos que no funcionan y sus derechos legales', body: [
        `Si no puede acceder a un juego que compró, si difiere de forma importante de su descripción o si tiene un defecto que lo hace inutilizable, escriba a ${support} e indíquenos de qué juego se trata y qué ha fallado. Según la ley del lugar donde reside, puede tener derecho a una reparación, una sustitución, una reducción del precio o un reembolso. No le remitiremos al creador en lugar de ocuparnos nosotros.`,
        'La legislación de la UE y del Reino Unido suele conceder 14 días para desistir de una compra en línea. Los juegos, los regalos y las habilidades de construcción son contenido digital que recibe en cuanto paga, por lo que, antes de pagar, marca una casilla en la que solicita el acceso inmediato y confirma que pierde ese derecho de 14 días. Para un juego, el reembolso descrito arriba sigue aplicándose. Nada de esta política limita los derechos que le otorga la legislación de consumo del lugar donde reside, incluidos los derechos relativos a contenido defectuoso o no entregado y a pagos no autorizados.',
      ] },
      { h: '4. Compras definitivas', body: [
        `Una vez transcurridos ${window} o cuando haya jugado ${minutes} minutos, la compra de un juego es definitiva, salvo que la ley exija un reembolso o que decidamos otra cosa conforme a la sección 2.`,
        'Los juegos comprados como regalo para un amigo no son reembolsables: el juego pasa a su amigo en el momento en que usted paga, y antes de pagar usted confirma que ninguno de los dos puede reembolsarlo. Las habilidades de construcción no son reembolsables: una habilidad se muestra completa en el momento en que usted paga. Las licencias de creador se reembolsan cuando la ley lo exige; escriba al equipo de asistencia si algo salió mal. Los objetos virtuales, la moneda del juego y el progreso no se reembolsan por separado, salvo que la ley lo exija.',
      ] },
      { h: '5. Moneda de pago', body: [
        'Los reembolsos se abonan en el método de pago original y, cuando es posible, en la moneda de pago original. Si pagó en su moneda local en el proceso de pago, nuestro proveedor de pagos le devuelve el dinero en esa moneda siguiendo su proceso de reembolso para la conversión original. No recalculamos un reembolso con un tipo de cambio más reciente ni con nuestra moneda de liquidación. Los plazos de abono de su banco y las comisiones que el emisor de su tarjeta haya cobrado por su cuenta escapan a nuestro control.',
      ] },
      { h: '6. Disputas con su banco', body: [
        `Si algo va mal con una compra, use Reembolsar o escriba primero a ${support}: es más rápido que una disputa. Si, en cambio, disputa un pago con su banco, lo que compró sale de su biblioteca mientras la disputa esté abierta. Vuelve si la disputa se resuelve a nuestro favor y no vuelve si se resuelve a favor de usted. Podemos investigar el abuso deliberado y reiterado de reembolsos o disputas, pero nunca le negamos por ello un derecho que le otorgue la ley.`,
      ] },
    ];

    case 'content': return [
      { h: '1. Dónde se aplica esta política', body: [
        `${brand} da la bienvenida a los juegos independientes, incluidos los creados con ayuda de IA y los de temática adulta no pornográfica. Esta política se aplica a todo lo que hay en el Servicio: juegos y sus actualizaciones, fichas, portadas, capturas de pantalla, tráileres, reseñas, mensajes, enlaces, archivos descargables y todo lo que un juego genere mientras se ejecuta. Se aplica por igual a juegos gratuitos y de pago. Una advertencia de contenido, una verificación de edad, una ficha gratuita o un enlace externo nunca hacen aceptable un contenido prohibido.`,
      ] },
      { h: '2. Temática adulta y contenido sexual', body: [
        'Se permiten la temática adulta no sexual, el combate fantástico o realista, el terror, el lenguaje fuerte y el romance no explotador cuando el juego los declara con exactitud. Los juegos cuyo contenido declarado alcanza el nivel 18+ se etiquetan como 18+, sus portadas se difuminan y los jugadores confirman su edad antes de jugar. La desnudez no sexual en un contexto narrativo, artístico o educativo legítimo debe declararse y se revisa; no debe ser pornográfica ni tener como fin principal la excitación sexual.',
        'Nunca se permite, se declare o no, sea de pago o gratuito:',
        { list: [
          'la pornografía, la actividad sexual explícita y el contenido sexual interactivo destinado a la gratificación sexual;',
          'los servicios sexuales o la solicitud de ellos, incluidos los enlaces a ellos;',
          'el contenido sexual no consentido o explotador, y el contenido sexual que involucre a personas reales e identificables;',
          'cualquier sexualización de menores o de personajes presentados como niños, incluido el material ficticio, dibujado o generado por IA.',
        ] },
      ] },
      { h: '3. Juegos de azar, premios y dinero', body: [
        `No se permiten: los juegos de azar y las apuestas de cualquier tipo; las loterías y los sorteos; los juegos de azar o de habilidad con dinero real; los concursos, game jams, desafíos o clasificaciones que otorgan dinero en efectivo, criptomonedas, tarjetas regalo u otros premios de valor real, o que cobran una cuota de inscripción; la venta de fichas, tiradas o monedas para juegos de estilo casino; ni las recompensas aleatorias por las que los jugadores pagan dinero real.`,
        'Los juegos no deben ofrecer retiro de dinero, valor almacenado, monedas u objetos que puedan intercambiarse o venderse por dinero real, especulación con criptomonedas ni venta de objetos virtuales fuera de la economía ficticia del propio juego. Las recompensas, el botín y el progreso habituales del juego sin valor monetario están permitidos, incluidas las mecánicas ficticias de cartas o dados con las que no se puede comprar ni ganar nada de valor.',
      ] },
      { h: '4. Otros contenidos y conductas prohibidos', body: [
        { list: [
          'el contenido ilegal, las amenazas, el acoso dirigido, el odio contra grupos protegidos y la promoción de la violencia real, el extremismo, las autolesiones o el suicidio;',
          'la infracción de derechos de autor, marcas o derechos de imagen, la suplantación de identidad, las fichas engañosas y las copias de juegos de otros creadores;',
          'las violaciones de la privacidad, la divulgación de datos personales (doxxing) y la recopilación de datos personales, contraseñas o datos de pago a través de un juego;',
          'el malware, el spyware, la minería de criptomonedas, las descargas ocultas, el acceso no autorizado a redes y los intentos de escapar del entorno aislado (sandbox) del juego;',
          'la manipulación de reseñas, ventas, clasificaciones, logros o tablas de puntuaciones, el abuso de cupones o referidos, los pedidos falsos, las autocompras destinadas a mover dinero y las solicitudes de pago engañosas;',
          `la venta de bienes o servicios regulados o prohibidos a través de juegos o enlaces; el cobro de pagos, propinas, donaciones o micromecenazgo dentro de un juego o mediante enlaces, fuera del proceso de pago de la plataforma; y la venta de moneda o de objetos del juego por dinero real.`,
        ] },
      ] },
      { h: '5. Contenido generado por IA y declaraciones', body: [
        'La creación asistida por IA es bienvenida. El creador sigue siendo responsable de lo que el juego contiene o genera, incluidos los derechos sobre sus recursos. Declare con exactitud los descriptores de contenido, los idiomas, los dispositivos y demás metadatos, y actualícelos cuando una nueva versión los cambie. Un juego que genera contenido mientras se ejecuta necesita salvaguardas que lo mantengan dentro de esta política.',
      ] },
      { h: '6. Revisión, denuncias y apelaciones', body: [
        `Cada versión se comprueba automáticamente antes de publicarse: se juega en un navegador de prueba, se compara con su contenido declarado y se rechaza si infringe esta política. Los administradores pueden revisar, retirar de la lista o eliminar juegos, restringir funciones, suspender ventas o cuentas, conservar pruebas e informar a las autoridades cuando la ley lo exija. Las medidas son proporcionadas; si existe un daño inminente o una orden legal, podemos actuar sin previo aviso.`,
        `Denuncie un juego con "Denunciar este juego" en su página, o escriba a ${legal} indicando dónde está el contenido y por qué infringe esta política. Las reclamaciones por derechos de autor siguen la Política de derechos de autor. Cuando la ley lo exija, acusamos recibo de las denuncias, explicamos nuestras decisiones y le permitimos pedir que se revisen escribiendo a ${legal}. Las restricciones de pago siguen el Acuerdo de distribución para creadores; nunca son una sanción que suprima ganancias debidas válidamente.`,
      ] },
      { h: '7. Normas de los proveedores de pago', body: [
        'Estas normas son deliberadamente al menos tan estrictas como las de nuestros proveedores de pagos y de pagos a creadores para los productos que vendemos y los pagos que realizamos. Si esas normas cambian, podemos restringir los juegos afectados, con aviso cuando sea posible y sin quitar a los jugadores lo que ya compraron. Nunca intente canalizar una venta prohibida mediante otra moneda, otro proveedor, una donación, un enlace externo o una descripción falsa.',
      ] },
    ];

    case 'creators': return [
      { h: 'Acerca de este acuerdo', body: [
        `Este Acuerdo de Distribución para Creadores se celebra entre ${op} («${brand}») y la persona o entidad jurídica que publica juegos en ${brand} («Creador»). Regula cómo ${brand} distribuye y vende los juegos y las guías de creación del Creador («Productos») y cómo le remunera. También se aplican las Condiciones del Servicio, la Política de Contenido y Uso Aceptable y la Política de Ganancias y Pagos para Creadores. El Creador debe aceptar este Acuerdo y la Política de Ganancias y Pagos para Creadores antes de poner un Producto a la venta o vincular un método de cobro.`,
      ] },
      { h: '1. Capacidad y requisitos', body: [
        'El Creador confirma que tiene capacidad para celebrar este Acuerdo y los derechos necesarios para distribuir cada Producto. El Creador identifica al beneficiario legal como persona física o empresa y facilita datos exactos sobre su país y situación fiscal. Antes de vincular un método de cobro, el Creador debe superar la verificación de identidad y completar la documentación fiscal exigida. El Creador no debe ser una persona sujeta a sanciones ni ser propiedad de una ni estar controlado por una, y debe encontrarse donde nuestro proveedor de pagos a creadores pueda pagarle y la ley permita el pago. El Creador debe mantener esa información actualizada y responde por los colaboradores, agentes y herramientas de publicación automatizada que autorice.',
      ] },
      { h: '2. Titularidad y derechos que usted concede', body: [
        `El Creador conserva la titularidad de sus Productos. Mientras un Producto esté publicado, el Creador concede a ${brand} una licencia mundial y no exclusiva para alojar, almacenar en caché, probar, poner a disposición, comercializar, distribuir y vender licencias del Producto a los jugadores a través del Servicio, incluido en nuestras aplicaciones; para usar su nombre, capturas de pantalla, portada y descripción para promocionarlo; y para realizar las adaptaciones técnicas necesarias para la entrega, la compatibilidad, la seguridad y la accesibilidad.`,
        `${brand} puede permitir que sus proveedores de alojamiento y de servicios usen estos derechos únicamente para prestarle servicios. No vendemos la propiedad intelectual del Creador, y este acuerdo no nos permite entrenar modelos de IA con el código o el contenido del Creador. El Creador sigue siendo libre de publicar en otros lugares.`,
        'La licencia subsiste tras la retirada de la publicación o la terminación solo en la medida necesaria para respetar las licencias que los jugadores ya compraron, resolver disputas y conservar los registros obligatorios.',
      ] },
      { h: '3. Quién vende y quién responde de qué', body: [
        `${brand} vende licencias de los Productos a los jugadores en su propio nombre y por su propia cuenta, en virtud de los derechos que le concede el Creador. El dinero que pagan los jugadores es ingreso de ${brand}, no dinero recibido ni custodiado por cuenta del Creador: ${brand} no es agente ni cobrador del Creador, no mantiene dinero de los jugadores en fideicomiso ni en depósito de garantía para el Creador y no transfiere dinero a nadie en nombre del Creador. El único derecho económico del Creador es la regalía prevista en este acuerdo. ${brand} gestiona el proceso de pago, la entrega, los recibos, la atención al cliente, los impuestos sobre la transacción, los reembolsos y los contracargos. El Creador aporta el Producto, los derechos para distribuirlo, la información exacta y una ayuda técnica razonable para corregir los problemas que comuniquen los jugadores.`,
        `El Creador fija el precio en GBP de sus Productos dentro de las reglas de precios de ${brand}. ${brand} decide las monedas, los métodos de pago y los impuestos de sus propias ventas. Ninguna de las partes puede cambiar con carácter retroactivo la remuneración acordada de la otra, tampoco cambiando de proveedor de pagos. El Creador es un contratista independiente, no un empleado, agente ni socio de ${brand}.`,
      ] },
      { h: '4. Envío de Productos', body: [
        'El Creador facilita metadatos completos y exactos: qué es el Producto, capturas de pantalla y descripción, dispositivos compatibles, idiomas, género y etiquetas, descriptores de contenido y clasificación por edad, y si necesita conexión o cuenta. El Creador identifica los componentes de terceros y cumple sus licencias. Los Productos deben cumplir la Política de contenido y uso aceptable y no deben incluir monetización oculta, cobros propios, propinas, donaciones, enlaces de pago externos, venta de moneda o de objetos del juego por dinero real, recopilación de datos no divulgada ni código malicioso.',
        `${brand} puede probar, revisar, rechazar, restringir, suspender o retirar Productos conforme a sus normas publicadas y a la ley, y explica el motivo cuando puede. La aprobación no certifica que un Producto sea lícito ni de buena calidad.`,
      ] },
      { h: '5. Regalías', body: [
        `${op} vende los Productos del Creador a los jugadores en ${brand} y paga al Creador una regalía por cada venta. Por cada venta, ${brand} retiene una única comisión de plataforma, y la regalía del Creador es el resto de la venta computable del Producto, calculada en libras esterlinas (GBP) sea cual sea la moneda en la que pagó el jugador:`,
        { rows: [
          ['Ventas de juegos, incluidos los juegos comprados como regalo', `Creador ${share} %, ${brand} ${cut} %`],
          ...(openCut < cut ? [['Ventas de juegos mientras su habilidad de construcción se comparte gratis (Open Implementation)', `Creador ${openShare} %, ${brand} ${openCut} %`] as [string, string]] : []),
          ['Ventas de habilidades de construcción', `Creador ${skillShare} %, ${brand} ${skillPct} %`],
          [`Comisiones de procesamiento de pagos y de pagos a creadores`, `Las paga ${brand} con su comisión`],
          ['Ganancias y retiros', 'Libras esterlinas (GBP)'],
          ['Retiro mínimo', minGbp],
          ['Período de revisión antes de que las ganancias estén disponibles', `${hold} después del pago correcto`],
        ] },
        `La venta computable, sobre la que se calcula la regalía, es el precio en GBP del Producto vendido, después de los descuentos que financia el Creador y sin incluir los impuestos sobre la transacción; un descuento o cupón financiado por ${brand} no la reduce. La comisión se cobra una sola vez e incluye ya las comisiones de procesamiento de pagos y de pagos a creadores; no se vuelven a deducir de las ganancias ni de los retiros del Creador, y las comisiones que surjan después de una venta nunca cambian su reparto. Las retenciones fiscales obligatorias se muestran por separado. La conversión de moneda y los cargos bancarios del jugador no reducen las ganancias del Creador. Las licencias de creador son ventas propias de ${brand} y no generan parte para el creador. El porcentaje queda fijado al realizarse el pedido. Los reembolsos, contracargos y otras anulaciones ajustan las ganancias atribuibles al importe afectado. La consola muestra las ventas, la comisión y las ganancias. Los cambios en la comisión se anuncian con al menos 30 días de antelación y solo se aplican a los pedidos realizados a partir de su fecha de efecto; las ganancias devengadas siguen sus condiciones originales.`,
        `La consola para creadores muestra las ventas, ganancias, ajustes y pagos del Creador. Comunique los posibles errores a ${support}; los investigamos de buena fe y los corregimos con ajustes registrados.`,
      ] },
      { h: '6. Pagos', body: [
        `Las ganancias del Creador son importes que ${op} le debe en virtud de este acuerdo. No son un depósito, una cuenta de garantía (escrow), un monedero ni dinero que pueda enviarse a otros usuarios. ${brand} las paga con sus propios fondos a través de un proveedor de pagos empresariales autorizado, solo a una cuenta de cobro verificada a nombre del propio Creador (o, si es una empresa, a nombre de la empresa), conforme a la Política de ganancias y pagos a creadores; nunca paga a un tercero por indicación del Creador. El Creador no necesita una cuenta con ningún proveedor de pagos. Que un proveedor no entregue un pago no anula lo adeudado. Si una transferencia se devuelve, por ejemplo porque los datos de cobro eran incorrectos o el banco receptor la rechazó, ${brand} vuelve a abonar el importe que realmente se le devolvió: en una transferencia internacional (SWIFT) devuelta, las comisiones que los bancos intermediarios o receptores descontaron por el camino corren a cargo del Creador.`,
        `${brand} puede retener un pago durante un tiempo razonable por reembolsos pendientes, disputas abiertas o alertas tempranas de fraude, riesgo de contracargos, investigaciones de fraude, controles de sanciones, un pago que no coincide con su pedido, formularios fiscales pendientes o caducados, verificación del destinatario o requisitos legales, y comunica al Creador el motivo y qué debe hacer cuando la ley lo permite. Antes de que las ganancias estén disponibles, ${brand} aplica controles antifraude: el primer retiro del Creador espera a que se revisen las ventas que lo originan; las ganancias de una venta quedan retenidas para su revisión cuando el comprador parece vinculado al Creador (la misma cuenta, tarjeta, dominio de correo, red o dispositivo) o cuando las ventas muestran patrones típicos de fraude, nunca por cuánto o con qué rapidez se vende un juego; y mientras el Creador es nuevo, una parte fijada de cada venta puede mantenerse en reserva durante un período fijado y liberarse automáticamente si no surge ninguna disputa. Cambiar el correo de inicio de sesión o la cuenta de cobro y autorizar un retiro requieren verificación en dos pasos o una llave de acceso, y los retiros esperan 48 horas tras un cambio del correo de inicio de sesión o de la cuenta de cobro.`,
        `Pagos en yuanes chinos (CNY). Cuando el Creador es una persona física que cobra en CNY conforme a la Política de Ganancias y Pagos para Creadores, el Creador también presta a ${op} servicios de desarrollo de software para cada uno de sus Productos mientras esté publicado: desarrollar y entregar el Producto y sus actualizaciones, y mantenerlo, incluida la corrección de los problemas que comuniquen los jugadores. La regalía de la sección 5 es la remuneración íntegra de estos servicios; no hay ninguna tarifa aparte. Los servicios se prestan desde la fecha en que el Creador acepta este acuerdo hasta que termina. En los pagos en CNY, ${op} declara cada pago como remuneración por estos servicios de desarrollo de software. Para cada pago, el Creador puede descargar desde la consola de creador un comprobante de pago que indica el nombre de ambas partes, la fecha en que el Creador aceptó este acuerdo, el período que cubre el pago y su importe, y presentarlo junto con este acuerdo al proveedor del monedero cuando se le solicite.`,
      ] },
      { h: '7. Reembolsos, disputas e impuestos', body: [
        `${brand} gestiona los reembolsos y las disputas de los jugadores. Cuando el emisor de una tarjeta informa de que una venta puede ser fraudulenta, ${brand} puede reembolsar íntegramente al jugador. Cuando una venta se reembolsa total o parcialmente, se anula, es objeto de contracargo o se determina que es fraudulenta, se revierten tanto las ganancias del Creador como la comisión de ${brand} por esa venta, en proporción al importe reembolsado; la comisión de procesamiento de pagos no recuperada en una venta reembolsada, las comisiones por disputa y las comisiones de pagos a creadores corren a cargo de ${brand}. Los importes ya pagados pueden compensarse con las ganancias futuras del Creador o recuperarse según permita la ley; ${brand} nunca carga en la cuenta bancaria del Creador sin autorización y nunca deduce dos veces el mismo ajuste. Un reembolso parcial mantiene el acceso del jugador al Producto; un reembolso total completado pone fin al acceso derivado de la compra afectada. Mientras una disputa está abierta, el jugador conserva el acceso y las ganancias de esa venta quedan retenidas; si la disputa se pierde, termina el acceso derivado de esa compra, y si se gana, las ganancias retenidas se restablecen una sola vez.`,
        `El Creador es responsable de sus propios impuestos sobre la renta y debe aportar un formulario fiscal válido en la consola de creador como parte de la verificación. El formulario aplicable depende de su situación fiscal e incluye el formulario W-9 del IRS para personas estadounidenses y formularios como W-8BEN o W-8BEN-E para personas físicas y entidades no estadounidenses que reúnan los requisitos. El número de contribuyente de un W-9 puede cotejarse con el IRS antes del primer pago; si falta el número de un beneficiario estadounidense o no coincide, la ley de EE. UU. exige una retención de respaldo del 24% de los pagos declarables, que se muestra por separado como impuesto. Un formulario W-8 es válido hasta el final del tercer año natural posterior a su firma; le pedimos uno nuevo 90 días antes de que caduque, y los pagos esperan desde la fecha de caducidad hasta que conste un formulario válido. ${brand} practica las retenciones y presenta las declaraciones que exija la ley, también sobre regalías pagadas a personas no estadounidenses cuando corresponda, y emite formularios como el 1099 o el 1042-S cuando sea necesario.`,
      ] },
      { h: '8. Protección de datos y seguridad', body: [
        'El Creador usa los datos de los jugadores que recibe solo para operar y dar soporte a su Producto, nunca los vende y los mantiene seguros. Los juegos no deben recopilar datos de pago, contraseñas, datos sensibles ni datos de menores. El Creador nos informa con prontitud de cualquier problema de seguridad que afecte a los jugadores o al Servicio.',
      ] },
      { h: '9. Garantías, indemnización y responsabilidad', body: [
        `El Creador confirma que sus Productos y envíos son propios o cuentan con la licencia adecuada, están descritos con exactitud, no contienen código intencionadamente dañino y son lícitos. El Creador asumirá las reclamaciones razonables de terceros y los costes directos causados por su incumplimiento de estas promesas, una infracción o una conducta ilícita; ${brand} se lo notificará con prontitud y cooperará.`,
        'Ninguna de las partes es responsable de pérdidas indirectas imprevisibles. La responsabilidad total de cada parte se limita a la mayor de estas cantidades: GBP 100 o la remuneración pagada o pagadera por los Productos afectados en los 12 meses anteriores, salvo los importes adeudados, los reembolsos obligatorios, las infracciones, los incumplimientos de confidencialidad y de protección de datos, las reclamaciones indemnizadas, el fraude y la responsabilidad que no pueda limitarse. Ninguna de las partes garantiza ventas, clasificaciones ni ingresos.',
      ] },
      { h: '10. Confidencialidad, duración y terminación', body: [
        'Cada parte mantiene la confidencialidad de las condiciones comerciales no públicas, la información de seguridad y los datos personales de la otra.',
        `Este acuerdo dura hasta que termina. El Creador puede dejar de vender un Producto o poner fin al acuerdo en cualquier momento desde la consola. ${brand} puede ponerle fin por un incumplimiento grave tras un aviso y una oportunidad de subsanarlo, o de inmediato en caso de fraude grave, contenido prohibido o riesgos de seguridad o legales. Las licencias existentes de los jugadores, las ganancias devengadas, los reembolsos, los impuestos y los registros subsisten. Al terminar, ${brand} paga el saldo válido tras los ajustes legítimos, incluso por debajo del retiro mínimo habitual una vez completadas las comprobaciones aplicables; las ganancias nunca se pierden por inactividad.`,
      ] },
      { h: '11. Cambios y disputas', body: [
        `Avisamos con al menos 30 días de antelación, por correo electrónico y en la consola, de cualquier cambio en la comisión u otra condición comercial importante, con la opción de dejar de vender antes de que se aplique. Este acuerdo se rige por las leyes de ${state} y la legislación federal aplicable de los Estados Unidos, sin perjuicio de las normas imperativas. Escriba primero a ${support}; las disputas no resueltas se someten a los tribunales competentes de ${state}. Las notificaciones se envían al correo electrónico verificado de la cuenta y se muestran en la consola.`,
      ] },
    ];

    case 'payouts': return [
      { h: '1. Cómo se calculan las ganancias', body: [
        `Las ganancias de los creadores y los retiros se expresan en libras esterlinas (GBP), sea cual sea la moneda en la que pagaron los jugadores. La comisión, que ya cubre las comisiones de procesamiento de pagos y de pagos a creadores, se establece en el Acuerdo de Distribución para Creadores. Los cambios en estas condiciones nunca se aplican a las ganancias que ya tiene.`,
        { rows: [
          ['Ganancias y retiros', 'Libras esterlinas (GBP)'],
          ['Período de revisión', `${hold} desde que se confirma el pago`],
          ['Retiro mínimo', `${minGbp} de ganancias disponibles`],
          [`Método de pago`, `Transferencia bancaria a una cuenta verificada a su nombre, en una de estas monedas: ${payoutCurrencies}`],
        ] },
      ] },
      { h: '2. Estados de sus ganancias', body: [
        { list: [
          `Pendientes: ganancias provisionales o que se encuentran dentro del período de revisión de ${hold} posterior a la confirmación del pago. Las ganancias pueden quedar retenidas mientras se resuelve un reembolso, una disputa o una alerta temprana de fraude, o mientras una venta se revisa según nuestros controles antifraude.`,
          `Disponible: pasado el período de revisión y libre para retirarse una vez que tenga al menos ${minGbp} disponibles, sujeto a su verificación.`,
          'Reservadas: asignadas a una solicitud de pago en trámite. El importe reservado queda fuera de otras solicitudes hasta que resolvamos ese pago.',
          `Enviado: nuestro proveedor de pagos a creadores ha enviado la transferencia. El banco o servicio de cobro del destinatario puede necesitar más tiempo para abonar los fondos. Lo marcamos como entregado cuando tenemos confirmación de la recepción; si los fondos se devuelven, el importe que se nos devuelve vuelve a sus ganancias disponibles (véase la sección 4).`,
        ] },
        'El período de revisión no impide que reembolsos o disputas posteriores ajusten las ganancias. Podemos retrasar la disponibilidad o el pago por un motivo proporcionado, como una revisión de riesgos, un problema técnico o una obligación legal, y le diremos el motivo; seguimos siendo responsables de pagar lo que debemos.',
      ] },
      { h: '3. Antes de cobrar', body: [
        `Para configurar sus pagos, indique quién es el beneficiario legal, ya sea una persona física o una empresa, y facilite los datos del país correspondiente. Acepte el Acuerdo de Distribución para Creadores y esta política, complete la verificación de identidad y entregue la información fiscal exigida. Una vez superadas esas comprobaciones, puede vincular y verificar un método de cobro a su nombre o al de una entidad que esté autorizado a representar. Solo pagamos a una cuenta a su nombre o a nombre de su empresa, nunca a un tercero. Los pagos a creadores están disponibles para quienes residen en los países indicados en la sección 8 de los Términos del Servicio. Las monedas, métodos y límites disponibles dependen de nuestro proveedor de pagos a creadores, de la legislación aplicable y de las opciones de pago que ofrecemos. Realizamos los pagos con fondos propios a través de un proveedor de pagos empresariales autorizado. Sus datos bancarios se envían directamente a ese proveedor; solo conservamos su referencia para la cuenta y datos enmascarados, como los últimos cuatro caracteres. El proveedor comprueba, cuando puede, el nombre del titular de la cuenta frente a su nombre de beneficiario legal: si no coincide, los pagos se bloquean hasta que introduzca datos correctos, y si la coincidencia es aproximada o el proveedor no puede comprobarla, la revisamos nosotros, lo que puede incluir pedirle un extracto bancario y una verificación de identidad con un documento y un selfi.`,
        `Los pagos en yuanes chinos (CNY) se envían a un monedero digital en China continental y solo están disponibles mientras CNY figure entre las monedas indicadas en la sección 1. Solo pueden usarlos personas físicas, no empresas, de 18 años o más que sean ciudadanos de China continental o residentes de Hong Kong o Macao con permiso de viaje al continente. Escriba su nombre en pinyin exactamente como en su documento de identidad, con un espacio entre apellido y nombre. Declaramos estos pagos como remuneración por los servicios de desarrollo de software descritos en la sección 6 del Acuerdo de Distribución para Creadores: el desarrollo, la entrega y el mantenimiento de los juegos que nos licencia. Cada pago puede ser como máximo de CNY 50,000, y el proveedor del monedero limita a cada persona a CNY 300,000 al año de todos los remitentes, no solo de nosotros; dejamos de pagarle cuando nuestros pagos alcanzan CNY 300,000 en un año natural. La primera vez que reciba un pago, el proveedor del monedero puede pedirle que vincule una tarjeta bancaria en un plazo de 72 horas y que suba documentos en un plazo de 24 horas; usted es responsable de aportarlos. Los documentos que puede presentar son el Acuerdo de Distribución para Creadores y el comprobante de pago que puede descargar para cada pago en la consola de creador. Si no se completan estos pasos, la transferencia se cancela y su importe vuelve a sus ganancias disponibles.`,
        'Cuando su cuenta tenga habilitados los pagos, puede retirar una parte o la totalidad de su saldo disponible en GBP, desde el mínimo, con sujeción a los límites aplicables. Antes de que autorice la transferencia, le mostramos el importe en GBP, cualquier retención fiscal obligatoria, la moneda de recepción, el tipo de cambio cuando el pago se convierte, el importe estimado que recibirá y el plazo estimado. Los retiros autorizados se envían automáticamente a través de nuestro proveedor de pagos a creadores. Si una nueva cotización le daría menos de lo que autorizó, le pedimos que la acepte antes de continuar. Su banco receptor puede cobrar sus propias comisiones.',
        'No facilite información falsa ni divida los pagos para eludir límites. Los nuevos datos de cobro se comprueban antes de usarse y le avisamos cuando cambian; una cuenta de cobro modificada solo se usa para retiros 48 horas después del cambio, y los retiros también esperan 48 horas cuando cambia el correo de inicio de sesión de su cuenta (avisamos tanto a la dirección antigua como a la nueva). Cambiar la cuenta de cobro y autorizar un retiro requieren verificación en dos pasos o una llave de acceso. Su primer retiro se revisa antes de enviarse. Un pago ya en curso nunca se redirige a datos nuevos.',
      ] },
      { h: '4. Comisiones, pagos fallidos y ajustes', body: [
        `Las comisiones de los pagos a creadores las pagamos nosotros con nuestra comisión y nunca se deducen de su retiro. Mostramos por separado las retenciones fiscales obligatorias. Si una transferencia falla, se devuelve o se cancela, confirmamos el resultado con nuestro proveedor de pagos a creadores y restablecemos el importe una sola vez, antes de enviar una nueva. En una transferencia internacional (SWIFT) devuelta, restablecemos el importe que realmente se nos devolvió: las comisiones que los bancos intermediarios o receptores descontaron por el camino corren a su cargo, así que revise con cuidado sus datos de cobro. Si un retiro requiere un paso por su parte, se lo indicamos en la consola y por correo electrónico; si no se completa en 7 días, un retiro aún no financiado se cancela y su importe vuelve a sus ganancias disponibles. Un retiro aún no financiado también se cancela si sus ganancias liquidadas quedan por debajo de cero, por ejemplo tras perder una disputa. Los reembolsos y contracargos ajustan las ganancias de la venta afectada. Cualquier importe ya pagado puede compensarse con ganancias futuras conforme al Acuerdo de Distribución para Creadores.`,
      ] },
      { h: '5. Suspensión, terminación e importes no reclamados', body: [
        `Podemos suspender los pagos por falta de verificación, indicios fundados de fraude, sanciones, órdenes legales, disputas importantes, restricciones del proveedor o cambios recientes en los datos de cobro, y le diremos qué hacer en la medida en que la ley lo permita. Cuando una cuenta o el acuerdo terminan, pagamos el saldo válido tras los ajustes legítimos, incluso por debajo del mínimo cuando sea factible. Las ganancias nunca caducan por inactividad. Los importes que no podamos pagar se tratan conforme a la legislación sobre bienes no reclamados. Consultas: ${support}.`,
      ] },
    ];

    case 'privacy': return [
      { h: '1. Quiénes somos', body: [
        `Esta Política de privacidad explica cómo ${op} ("nosotros") recopila y usa información cuando usted utiliza ${brand} como jugador, creador o visitante. ${op} es el responsable del tratamiento de los datos del Servicio. Contacto: ${legal}, ${op}, ${address}.`,
      ] },
      { h: '2. Qué recopilamos', body: [
        { list: [
          'Cuenta: dirección de correo electrónico, nombre visible, su función (jugador, creador, administrador), su confirmación de edad y cómo inicia sesión.',
          'Juego: los juegos a los que juega y durante cuánto tiempo, el tiempo de prueba, las partidas guardadas, las estadísticas y las entradas de tablas de puntuaciones que los juegos guardan con nosotros, los mensajes retransmitidos en salas multijugador, las compras, los reembolsos y las reseñas.',
          'Amigos: su código de amigo, sus amigos y solicitudes de amistad, a quién ha bloqueado, su estado y sus opciones de privacidad, sus mensajes de chat con amigos, las invitaciones a juegos y las denuncias que envía.',
          'Pedidos y pagos: lo que compró, el precio, los impuestos, la moneda y el importe que pagó, el estado y las referencias del pago, y los datos de facturación y la información limitada de la tarjeta que Stripe nos devuelve (como la marca de la tarjeta, los cuatro últimos dígitos y el país). Stripe trata los datos completos de su tarjeta; nunca vemos el número completo de su tarjeta.',
          'Creadores: proyectos, archivos subidos, versiones, capturas de verificación, fichas y conexiones de agentes. De los creadores que venden, recogemos datos del beneficiario legal y su país, la aceptación del acuerdo, información de verificación de identidad y fiscal, datos de cobro, ganancias e historial de pagos. Compartimos con Wise los datos del destinatario y de la transferencia que necesita para pagarle.',
          'Dispositivo, de forma aproximada: el tipo de dispositivo y la familia del navegador, además de las direcciones IP en registros de seguridad de corta duración. Sin la versión exacta del navegador y sin huella digital del dispositivo (fingerprinting).',
          `Lo que nos envía: mensajes al equipo de asistencia o a ${legal}, denuncias y apelaciones.`,
        ] },
      ] },
      { h: '3. Para qué la usamos', body: [
        'Para gestionar su cuenta; permitirle jugar y comprar juegos; entregar las compras, gestionar reembolsos y disputas; calcular y pagar a los creadores lo que les debemos; mostrar a los creadores cómo se juegan sus juegos; comprobar la seguridad y la originalidad de los juegos; prevenir el fraude y el abuso; responderle; y cumplir obligaciones legales, fiscales y contables.',
        'Cuando se aplica el RGPD o leyes similares, nos basamos en: la ejecución de nuestro contrato con usted (su cuenta, sus compras, los pagos a creadores); obligaciones legales (fiscales, contables, sanciones, derechos de los consumidores); nuestros intereses legítimos en la seguridad, la prevención del fraude, la moderación, la fiabilidad y la mejora del Servicio, ponderados frente a sus derechos; y su consentimiento cuando sea necesario, que puede retirar en cualquier momento.',
        'No vendemos información personal, no la compartimos para publicidad dirigida y no mostramos anuncios de terceros. No usamos su contenido ni sus datos para entrenar modelos de IA ajenos al funcionamiento del Servicio.',
      ] },
      { h: '4. Con quién la compartimos', body: [
        { list: [
          `Alojamiento: Cloudflare ejecuta el Servicio y los juegos, envía nuestros correos electrónicos y ejecuta las comprobaciones automáticas de los juegos subidos y las funciones de IA de las herramientas para creadores.`,
          `Pagos: Stripe procesa pagos y reembolsos, detecta fraudes, calcula impuestos y muestra monedas locales en el proceso de pago. Stripe puede recopilar datos personales, también mediante cookies y tecnologías similares en su página de pago, como datos de la transacción e información sobre el dispositivo y el navegador con los que paga, y los utiliza para prestarnos sus servicios, incluidas la prevención y detección del fraude, la autenticación y el análisis del funcionamiento de sus servicios, conforme a su propia Política de privacidad (stripe.com/privacy).`,
          'Pagos a creadores: Wise recibe los datos de pago y del destinatario necesarios para pagar a los creadores, conforme a su propio aviso de privacidad (wise.com). En los pagos en yuanes chinos (CNY), Wise transmite su nombre, su cuenta de monedero y el pago a Alipay, que los trata en China continental conforme a su propio aviso de privacidad (alipay.com).',
          'Creadores de los juegos que compra: ven estadísticas agregadas de ventas y de juego de sus propios juegos, no sus datos de pago ni su dirección de correo electrónico.',
          'Juegos y otros jugadores: un juego al que juega recibe su nombre de jugador y un identificador de jugador; sus reseñas y sus entradas en tablas de puntuaciones muestran su nombre público.',
          'Amigos: sus amigos ven su estado y, salvo que lo oculte en su configuración de privacidad, a qué juego está jugando y durante cuánto tiempo. Otras personas pueden encontrarle por su código de amigo, y por su nombre si usted lo permite.',
          'Asesores, autoridades y sucesores: nuestros asesores profesionales; las autoridades y los titulares de derechos cuando la ley lo exija o para proteger a las personas y el Servicio; y un comprador si se vende el Servicio, con sujeción a esta política.',
        ] },
      ] },
      { h: '5. Cuánto tiempo la conservamos', body: [
        `Conservamos los datos de la cuenta y de juego mientras su cuenta esté abierta. Cuando elimina su cuenta en su página Cuenta, su correo electrónico, nombre, partidas guardadas, estadísticas, puntuaciones y reseñas se eliminan de inmediato. Los registros de compras, pagos, pagos a creadores e impuestos se conservan, desvinculados de su nombre o correo electrónico cuando es posible, durante el tiempo que exija la ley, normalmente hasta 7 años. Los registros de seguridad se conservan durante poco tiempo.`,
        `Los mensajes de chat se eliminan ${chatDays} días después de enviarse, y de inmediato cuando usted o el amigo con quien chateó elimina su cuenta. Sus amigos, solicitudes de amistad, bloqueos e invitaciones se eliminan junto con su cuenta. Las denuncias de abuso se conservan para que podamos actuar sobre ellas.`,
      ] },
      { h: '6. Sus derechos', body: [
        `Según el lugar donde resida, puede solicitar ver, corregir, exportar o eliminar su información, limitar el uso que hacemos de ella u oponerse a él, y retirar su consentimiento. Puede eliminar su cuenta usted mismo en su página Cuenta. Envíe otras solicitudes a ${legal}. Es posible que necesitemos confirmar que es usted, aceptamos agentes autorizados cuando la ley lo exige y respondemos dentro del plazo que fija la ley. No le discriminaremos por ejercer sus derechos. También puede presentar una reclamación ante su autoridad local de protección de datos.`,
      ] },
      { h: '7. Menores', body: [
        `El Servicio no está dirigido a menores de 13 años, y no recopilamos a sabiendas información personal de ellos. Si sabemos que un menor de 13 años tiene una cuenta, la eliminamos junto con sus datos. Un padre, una madre o un tutor puede escribir a ${legal}.`,
      ] },
      { h: '8. Dónde se trata y seguridad', body: [
        `${op} tiene su sede en los Estados Unidos, y nuestros proveedores también tratan información en otros países. Cuando la ley lo exige, usamos garantías como las cláusulas contractuales tipo; pida los detalles a ${legal}. Protegemos la información con cifrado en tránsito y con acceso limitado a quienes lo necesitan, pero ningún servicio puede garantizar una seguridad absoluta. Si recibe pagos en yuanes chinos (CNY), sus datos de cobro se transfieren a China continental y se tratan allí.`,
      ] },
      { h: '9. Cambios y contacto', body: [
        `Podemos actualizar esta política. La fecha de entrada en vigor indica la versión vigente, y le informaremos de los cambios importantes antes de que se apliquen. Preguntas y solicitudes: ${legal}.`,
      ] },
    ];

    case 'cookies': return [
      { h: 'Cookies', body: [
        `${brand} es operado por ${op}. Solo usamos las cookies que el sitio necesita para funcionar: una que mantiene su sesión iniciada, una que recuerda su idioma para que las páginas que enviamos estén en él, una que permite que un juego que usted abrió sepa que puede ejecutarse para usted y, cuando juega sin cuenta, una que guarda su progreso como invitado en este navegador. No hay cookies de publicidad, analítica ni seguimiento, por lo que no hay nada que aceptar. Si alguna vez añadimos cookies opcionales, le preguntaremos primero y actualizaremos esta página antes de usarlas.`,
        'Cuando paga, la página de pago de Stripe instala sus propias cookies para la seguridad de los pagos y la prevención del fraude, conforme a la política de cookies de Stripe.',
      ] },
      { h: 'Almacenado en su navegador', body: [
        'Algunas opciones se guardan solo en este navegador y nunca se nos envían:',
        { list: [
          'si los efectos visuales están activados o desactivados, y si fallaron en este dispositivo durante esta visita;',
          'los juegos a los que ha jugado recientemente, los juegos que ha visto en la cola de descubrimiento y cuándo fue su última visita, para que la tienda pueda indicarle las novedades.',
        ] },
        `Borrar los datos del sitio en su navegador elimina todo ello. Los juegos pueden guardar sus propios datos en su navegador; esos datos pertenecen a cada juego. Consultas: ${legal}.`,
      ] },
    ];

    case 'copyright': return [
      { h: 'Nuestro enfoque', body: [
        `${brand} respeta la propiedad intelectual. Los creadores deben ser titulares de todo lo que suben y venden, o tener permiso para ello. ${op} es un proveedor de servicios en el sentido de la Digital Millennium Copyright Act de los EE. UU. (17 U.S.C. §512): respondemos a las notificaciones válidas de presunta infracción retirando el material o inhabilitando el acceso a él, permitimos a los creadores responder con contranotificaciones y cancelamos, en las circunstancias apropiadas, las cuentas de los infractores reincidentes. Este proceso no decide la titularidad en lugar de un tribunal.`,
      ] },
      { h: 'Agente designado', body: [
        `Nuestro agente para recibir notificaciones de presunta infracción está inscrito en el Directorio de Agentes Designados DMCA de la Oficina de Derechos de Autor de los EE. UU. (DMCA Designated Agent Directory) con el número de registro ${dmcaReg}, para ${op} y los nombres alternativos ${brand}, hearthcade.com, hearthcade.app y horylo.com.`,
        { rows: [['Agente designado', agent], ['Dirección postal', address], ['Teléfono', agentPhone], ['Correo electrónico', legal], ['Registro', dmcaReg]] },
        'La forma más rápida de enviar una notificación o una contranotificación es el formulario de esta página, que pide todos los elementos que exige la ley. Las notificaciones enviadas al agente por correo postal o electrónico se tramitan de la misma manera. El agente solo tramita notificaciones de derechos de autor; es posible que otras solicitudes que se le envíen no reciban respuesta.',
      ] },
      { h: 'Notificaciones de derechos de autor', body: [
        'Una notificación debe hacerse por escrito e incluir:',
        { list: [
          'la firma física o electrónica de una persona autorizada para actuar en nombre del titular de los derechos de autor;',
          'la obra protegida que se alega infringida (o una lista representativa, si son varias obras);',
          'el material que se alega infractor e información suficiente para localizarlo, como la dirección de la página del juego;',
          'su nombre, dirección, número de teléfono y dirección de correo electrónico;',
          'una declaración de que cree de buena fe que el uso no está autorizado por el titular de los derechos de autor, su agente o la ley;',
          'una declaración de que la información de la notificación es exacta y, bajo pena de perjurio, de que está autorizado para actuar en nombre del titular del derecho que se alega infringido.',
        ] },
        'Afirmar a sabiendas y falsamente que un material es infractor puede hacerle responsable de daños y perjuicios (17 U.S.C. §512(f)).',
      ] },
      { h: 'Qué ocurre con una notificación', body: [
        { list: [
          'Recibe por correo electrónico una copia de su notificación con su referencia en cuanto llega.',
          'Nuestro agente de derechos de autor la revisa, normalmente en un plazo de dos días hábiles. Si a una notificación le falta un elemento obligatorio, se responde indicando lo que falta.',
          `Cuando es válida, inhabilitamos de inmediato el acceso al juego: queda fuera de línea, no puede volver a ponerse en línea ni volver a publicarse por ninguna vía mientras la notificación siga vigente, y su ficha sale de la tienda. Los archivos y las compras se conservan.`,
          'Informamos al creador, con una copia de la notificación (su nombre, organización, correo electrónico y las obras y el material que indicó; no su dirección ni su número de teléfono), y de cómo enviar una contranotificación.',
          'Cada paso, correo electrónico y decisión queda registrado con su hora, y se conserva.',
        ] },
      ] },
      { h: 'Contranotificaciones', body: [
        'Si cree que su juego se retiró o se inhabilitó por error o por una identificación errónea, puede enviar a nuestro agente de derechos de autor una contranotificación. El formulario de esta página es para el creador del juego, con la sesión iniciada; se abre desde el enlace del correo que le enviamos. Una contranotificación debe incluir:',
        { list: [
          'su firma física o electrónica;',
          'el material retirado y dónde aparecía antes de su retirada;',
          'una declaración, bajo pena de perjurio, de que cree de buena fe que se retiró por error o por una identificación errónea;',
          'su nombre, dirección y número de teléfono, y una declaración de que acepta la jurisdicción del tribunal federal de distrito de los EE. UU. correspondiente a su dirección (o, fuera de los EE. UU., de cualquier distrito judicial en el que se nos pueda encontrar) y de que aceptará la notificación de los actos procesales de la persona que envió la notificación original o de su agente.',
        ] },
        'Reenviamos una contranotificación válida, con sus datos, a la persona que envió la notificación original, y restablecemos el material 10 días hábiles después (y no más de 14), salvo que esa persona nos informe antes de que ha presentado una acción judicial para impedir la infracción. Afirmar a sabiendas y falsamente que un material se retiró por error puede hacerle responsable de daños y perjuicios. Pueden seguir aplicándose otras normas de contenido.',
      ] },
      { h: 'Infractores reincidentes', body: [
        `Cada notificación válida que nos lleva a inhabilitar un juego de un creador supone una advertencia (strike) en su cuenta. Se retira si la notificación se retira o si el juego se restablece tras una contranotificación. Un creador con tres advertencias en un plazo de doce meses es un infractor reincidente: cancelamos su cuenta y dejamos de vender sus juegos, salvo que las circunstancias demuestren que las advertencias no correspondían a infracciones (por ejemplo, notificaciones retiradas posteriormente). Podemos actuar antes ante una infracción evidente o deliberada. Un creador cuya cuenta se haya cancelado no puede abrir una cuenta nueva.`,
      ] },
      { h: 'Medidas técnicas estándar', body: [
        `${brand} admite las medidas técnicas estándar que los titulares de derechos de autor utilizan para identificar o proteger obras protegidas, en el sentido de 17 U.S.C. §512(i), y no interfiere con ellas. Los juegos se sirven tal como sus creadores los subieron: no eliminamos de sus archivos avisos de derechos de autor, marcas de agua, archivos de licencia ni metadatos de derechos. Cada nueva versión se comprueba antes de publicarse para detectar copias de otros juegos de la plataforma, y los jugadores pueden denunciar un juego que copie la obra de otra persona.`,
      ] },
      { h: 'Otras reclamaciones', body: [
        `Para reclamaciones sobre marcas, suplantación de identidad, privacidad u otras cuestiones legales, escriba a ${legal} indicando el derecho afectado, dónde está el contenido y sus pruebas. Las tramitamos conforme a la Política de contenido y uso aceptable.`,
      ] },
    ];
  }
}
