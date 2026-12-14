import React, { useState } from 'react';
import { View, Text, Pressable, TextInput, ScrollView, StyleSheet, Modal } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';

type Contact = { name: string; initials: string };
type Mode = 'pay' | 'request';
type Screen = 'home' | 'amount' | 'review' | 'status';
type Outcome = 'pending' | 'paid' | 'declined';
const contacts: Contact[] = [
  { name: 'Ana M.', initials: 'AM' }, { name: 'Diego L.', initials: 'DL' },
  { name: 'Sofía R.', initials: 'SR' }, { name: 'Luis G.', initials: 'LG' },
  { name: 'Vale P.', initials: 'VP' }, { name: 'Marco T.', initials: 'MT' },
];
const money = (value: string) => Number(value).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function Button({ title, onPress, secondary = false, disabled = false, grow = false }: { title: string; onPress: () => void; secondary?: boolean; disabled?: boolean; grow?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [s.button, grow && { flex: 1 }, secondary && s.secondary, (pressed || disabled) && { opacity: disabled ? .3 : .65 }]}>
    <Text style={[s.buttonText, secondary && { color: '#111' }]}>{title}</Text>
  </Pressable>;
}
function IconButton({ icon, label, onPress }: { icon: React.ComponentProps<typeof Feather>['name']; label: string; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={s.iconButton}><Feather name={icon} size={22} color="#111" /></Pressable>;
}
export default function App() {
  const [screen, setScreen] = useState<Screen>('home');
  const [contact, setContact] = useState(contacts[0]);
  const [amount, setAmount] = useState('0');
  const [note, setNote] = useState('');
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<Mode>('pay');
  const [outcome, setOutcome] = useState<Outcome>('pending');
  const [info, setInfo] = useState<string | null>(null);
  const [last, setLast] = useState<string | null>(null);
  function choose(person: Contact) { setContact(person); setAmount('0'); setNote(''); setMode('pay'); setScreen('amount'); }
  function digit(key: string) {
    setAmount(old => {
      if (key === 'delete') return old.slice(0, -1) || '0';
      if (key === '.') return old.includes('.') ? old : old + '.';
      if (old.includes('.') && old.split('.')[1].length >= 2) return old;
      if (!old.includes('.') && old.length >= 5) return old;
      return old === '0' ? key : old + key;
    });
  }
  function review(next: Mode) { setMode(next); setScreen('review'); }
  function finish(next: Outcome) { setOutcome(next); setLast(`${mode === 'pay' ? 'Pago' : 'Solicitud'} · ${contact.name} · $${money(amount)} · ${next === 'paid' ? 'Completado' : 'Rechazado'} (demo)`); }
  return <SafeAreaProvider><View style={s.canvas}><SafeAreaView style={s.app} edges={['top', 'bottom']}><StatusBar style="dark" />
    <View style={s.demo}><View style={s.dot} /><Text style={s.demoText}>DEMO · SIN DINERO REAL</Text></View>
    {screen === 'home' ? <>
      <View style={s.header}><IconButton icon="user" label="Acerca de la demo" onPress={() => setInfo('Esta demo usa contactos ficticios y no conecta con tu banco. Los resultados se simulan y se borran al reiniciar.')} /><Text style={s.title}>Mis frecuentes</Text><IconButton icon="maximize" label="Escanear QR (próximamente)" onPress={() => setInfo('El escaneo QR se conectará después de validar el flujo de pago con Pey. Por ahora, elige un contacto para probar la experiencia.')} /></View>
      <ScrollView contentContainerStyle={s.homeContent} keyboardShouldPersistTaps="handled">
        <View style={s.grid}>{contacts.filter(p => p.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())).map(person =>
          <Pressable key={person.name} accessibilityRole="button" accessibilityLabel={`Pagar a ${person.name}`} onPress={() => choose(person)} style={s.contact}>
            <View style={s.avatar}><Text style={s.initials}>{person.initials}</Text></View><Text style={s.contactName}>{person.name}</Text>
          </Pressable>)}
        </View>
        {!contacts.some(p => p.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())) && <Text style={s.empty}>No encontramos ese contacto.</Text>}
        {last && <View style={s.activity}><Text style={s.eyebrow}>ÚLTIMA PRUEBA</Text><Text style={s.body}>{last}</Text></View>}
      </ScrollView>
      <View style={s.dock}><View style={s.actions}>{([
        ['git-branch', 'Dividir'], ['gift', 'Regalar'], ['clock', 'Programar'], ['users', 'Grupos'],
      ] as const).map(([icon, label]) => <Pressable key={label} accessibilityRole="button" accessibilityLabel={`${label}, próximamente`} style={s.action} onPress={() => setInfo(`${label} llegará después. En esta primera prueba puedes elegir un contacto y pagar o solicitar un importe.`)}><Feather name={icon} size={23} color="#222" /><Text style={s.actionLabel}>{label}</Text></Pressable>)}</View>
        <View style={s.search}><Feather name="search" size={20} /><TextInput value={query} onChangeText={setQuery} style={s.searchInput} placeholder="Buscar personas" placeholderTextColor="#888" accessibilityLabel="Buscar personas" /></View>
      </View>
    </> : <>
      <View style={s.header}><IconButton icon="arrow-left" label="Volver" onPress={() => setScreen(screen === 'review' ? 'amount' : 'home')} /><Text style={s.title}>{screen === 'amount' ? 'Enviar o solicitar' : screen === 'review' ? 'Revisar' : 'Tu prueba'}</Text><View style={{ width: 44 }} /></View>
      {screen === 'amount' ? <View style={s.amountScreen}>
        <View style={s.recipient}><View style={s.smallAvatar}><Text>{contact.initials}</Text></View><Text style={s.person}>{contact.name}</Text></View>
        <View style={s.amountSpace}><TextInput style={s.note} value={note} onChangeText={setNote} placeholder="¿Para qué es?" placeholderTextColor="#999" maxLength={80} accessibilityLabel="Concepto del pago" /></View>
        <View><Text accessibilityLabel={`Importe ${amount} pesos`} adjustsFontSizeToFit numberOfLines={1} style={s.amount}>${amount}</Text><Text style={s.currency}>MXN</Text></View>
        <View style={s.keypad}>{[['1','2','3'],['4','5','6'],['7','8','9'],['.','0','delete']].map((row, i) => <View key={i} style={s.keyRow}>{row.map(key => <Pressable key={key} accessibilityRole="button" accessibilityLabel={key === 'delete' ? 'Borrar dígito' : key === '.' ? 'Punto decimal' : key} onPress={() => digit(key)} style={({ pressed }) => [s.key, pressed && { backgroundColor: '#e8e8e8' }]}>{key === 'delete' ? <Feather name="delete" size={23} /> : <Text style={s.keyText}>{key}</Text>}</Pressable>)}</View>)}</View>
        <View style={s.buttonRow}><Button title="Solicitar" grow secondary disabled={Number(amount) <= 0} onPress={() => review('request')} /><Button title="Pagar" grow disabled={Number(amount) <= 0} onPress={() => review('pay')} /></View>
      </View> : screen === 'review' ? <View style={s.details}>
        <Text style={s.eyebrow}>{mode === 'pay' ? 'PAGAR A' : 'SOLICITAR A'}</Text><Text style={s.person}>{contact.name}</Text><Text style={s.summaryAmount}>${money(amount)}</Text><Text style={s.currency}>MXN</Text>{note !== '' && <Text style={s.body}>{note}</Text>}
        <View style={s.explanation}><Feather name="info" size={21} /><Text style={s.explanationText}>{mode === 'pay' ? 'En el flujo real, autorizarías el pago en tu banco. Aquí puedes simular el resultado.' : 'Esta prueba crea una solicitud ficticia. No se enviará ninguna notificación a tu contacto.'}</Text></View>
        <View style={{ flex: 1 }} /><Button title={mode === 'pay' ? 'Probar pago' : 'Probar solicitud'} onPress={() => { setOutcome('pending'); setScreen('status'); }} />
      </View> : <View style={s.details}>
        <View style={s.statusIcon}><Feather name={outcome === 'pending' ? 'clock' : outcome === 'paid' ? 'check' : 'x'} size={36} /></View>
        <Text style={s.statusTitle}>{outcome === 'pending' ? mode === 'pay' ? 'Esperando autorización' : 'Solicitud creada' : outcome === 'paid' ? 'Pago simulado' : 'Pago rechazado'}</Text>
        <Text style={s.body}>{contact.name} · ${money(amount)} MXN</Text>
        <Text style={s.muted}>{outcome === 'pending' ? 'En esta demo, tú eliges cómo termina la prueba.' : 'Este resultado es ficticio. No se movió dinero.'}</Text>
        <View style={{ flex: 1 }} />
        {outcome === 'pending' && <><Button title="Simular pago aprobado" onPress={() => finish('paid')} /><Button title="Simular rechazo" secondary onPress={() => finish('declined')} /></>}
        <Button title="Volver al inicio" secondary onPress={() => setScreen('home')} />
      </View>}
    </>}
    <Modal visible={info !== null} transparent animationType="fade" onRequestClose={() => setInfo(null)}><View style={s.scrim}><View style={s.modal}><Text style={s.title}>Primera versión</Text><Text style={s.body}>{info}</Text><Button title="Entendido" onPress={() => setInfo(null)} /></View></View></Modal>
  </SafeAreaView></View></SafeAreaProvider>;
}
const s = StyleSheet.create({
  canvas: { flex: 1, backgroundColor: '#f2f2f2', alignItems: 'center' }, app: { flex: 1, width: '100%', maxWidth: 480, backgroundColor: '#fff' },
  demo: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingTop: 8, paddingBottom: 10 }, dot: { width: 5, height: 5, borderRadius: 3, backgroundColor: '#888' }, demoText: { fontSize: 9, letterSpacing: 1.5, color: '#777' },
  header: { paddingHorizontal: 20, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }, title: { fontSize: 18, fontWeight: '500', letterSpacing: -.5 }, iconButton: { width: 44, height: 44, borderRadius: 24, backgroundColor: '#f7f7f7', alignItems: 'center', justifyContent: 'center' },
  homeContent: { paddingHorizontal: 20, paddingTop: 40, paddingBottom: 24 }, grid: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 30 }, contact: { width: '33.333%', alignItems: 'center', gap: 12 }, avatar: { width: 80, height: 80, borderRadius: 40, backgroundColor: '#f3f3f3', justifyContent: 'center', alignItems: 'center' }, initials: { fontSize: 24, color: '#555' }, contactName: { fontSize: 14, color: '#777' }, empty: { color: '#777', textAlign: 'center', padding: 20 },
  dock: { backgroundColor: '#f6f6f6', borderRadius: 32, padding: 20, gap: 22, marginHorizontal: 12, marginBottom: 12 }, actions: { flexDirection: 'row', justifyContent: 'space-between' }, action: { alignItems: 'center', gap: 12, minHeight: 54, flex: 1 }, actionLabel: { fontSize: 12 }, search: { backgroundColor: 'white', borderRadius: 30, minHeight: 54, paddingHorizontal: 18, flexDirection: 'row', alignItems: 'center', gap: 12 }, searchInput: { flex: 1, fontSize: 14, paddingVertical: 14 },
  amountScreen: { flex: 1, paddingHorizontal: 20, paddingTop: 12, paddingBottom: 18, gap: 16 }, recipient: { flexDirection: 'row', alignItems: 'center', gap: 10 }, smallAvatar: { width: 34, height: 34, borderRadius: 17, backgroundColor: '#f3f3f3', alignItems: 'center', justifyContent: 'center' }, person: { fontSize: 27, letterSpacing: -1 }, amountSpace: { flex: 1, justifyContent: 'flex-start', paddingTop: 20, minHeight: 55 }, note: { fontSize: 16, padding: 4 }, amount: { fontSize: 78, letterSpacing: -4, fontWeight: '600' }, currency: { fontSize: 12, color: '#888', letterSpacing: 1 }, keypad: { gap: 6 }, keyRow: { flexDirection: 'row', gap: 6 }, key: { flex: 1, height: 52, backgroundColor: '#f7f7f7', borderRadius: 30, alignItems: 'center', justifyContent: 'center' }, keyText: { fontSize: 25 }, buttonRow: { flexDirection: 'row', gap: 10, justifyContent: 'space-between' }, button: { backgroundColor: '#080808', minHeight: 54, borderRadius: 30, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 20, flexGrow: 0 }, secondary: { backgroundColor: '#fff', borderColor: '#e9e9e9', borderWidth: 1 }, buttonText: { color: 'white', fontSize: 16, fontWeight: '500' },
  details: { flex: 1, padding: 24, paddingTop: 42, gap: 16 }, eyebrow: { fontSize: 10, color: '#888', letterSpacing: 1.4 }, summaryAmount: { fontSize: 58, letterSpacing: -3, fontWeight: '600' }, body: { fontSize: 16, lineHeight: 24, color: '#333' }, explanation: { flexDirection: 'row', gap: 12, padding: 18, borderRadius: 20, backgroundColor: '#f6f6f6' }, explanationText: { flex: 1, fontSize: 14, lineHeight: 22, color: '#666' }, statusIcon: { height: 80, width: 80, borderRadius: 40, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f6f6f6' }, statusTitle: { fontSize: 30, letterSpacing: -1, fontWeight: '500' }, muted: { color: '#888', lineHeight: 22, fontSize: 14 }, activity: { padding: 20, gap: 10, backgroundColor: '#fafafa', borderRadius: 22, marginTop: 38 },
  scrim: { flex: 1, backgroundColor: '#00000055', alignItems: 'center', justifyContent: 'center', padding: 24 }, modal: { width: '100%', maxWidth: 350, backgroundColor: 'white', borderRadius: 28, padding: 24, gap: 20 },
});
