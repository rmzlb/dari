import SwiftUI
import UserNotifications

private struct DemoCamera: Identifiable {
    let id: String
    let name: String
    let zone: String
    let resolution: String
    let tempC: String
    let detectionLabel: String?
    let confidence: Int?
    let boxRect: CGRect? // normalized 0..1
    var aiEnabled: Bool
    let accent: Color
}

private struct DemoEvent: Identifiable {
    let id: String
    let camera: String
    let category: String // "Personne", "Animal", "Véhicule"
    let time: String
    let confidence: Int
    let summary: String
}

/// Complete, 100% offline native SwiftUI Interactive Demo Mode.
/// Ensures immediate rich utility on first launch with zero server or login required (App Store Guidelines 2.1 & 4.2).
struct DemoHomeView: View {
    @ObservedObject var store: DariServerStore
    @Environment(\.horizontalSizeClass) private var hSize

    @State private var selectedTab = 0
    @State private var energyPeriod = 0 // 0=24H, 1=7J, 2=30J
    @State private var cameraFilter = "Tous"
    @State private var selectedEvent: DemoEvent?
    @State private var alertBannerSent = false

    // Interactive camera AI states
    @State private var cameras: [DemoCamera] = [
        DemoCamera(
            id: "facade",
            name: "Façade",
            zone: "Portail & Allée",
            resolution: "4K · Direct",
            tempC: "7,4 °C",
            detectionLabel: "Personne",
            confidence: 94,
            boxRect: CGRect(x: 0.56, y: 0.28, width: 0.22, height: 0.52),
            aiEnabled: true,
            accent: DariTheme.green
        ),
        DemoCamera(
            id: "jardin",
            name: "Jardin",
            zone: "Terrasse Sud",
            resolution: "2K · Direct",
            tempC: "8,1 °C",
            detectionLabel: "Animal",
            confidence: 91,
            boxRect: CGRect(x: 0.24, y: 0.50, width: 0.24, height: 0.30),
            aiEnabled: true,
            accent: DariTheme.amber
        ),
        DemoCamera(
            id: "entree",
            name: "Entrée",
            zone: "Porche",
            resolution: "1080p · Direct",
            tempC: "6,9 °C",
            detectionLabel: nil,
            confidence: nil,
            boxRect: nil,
            aiEnabled: true,
            accent: DariTheme.blue
        ),
        DemoCamera(
            id: "salon",
            name: "Salon",
            zone: "Intérieur · Pièce de vie",
            resolution: "1080p · Direct",
            tempC: "20,4 °C",
            detectionLabel: nil,
            confidence: nil,
            boxRect: nil,
            aiEnabled: false,
            accent: DariTheme.ink
        ),
    ]

    private let demoEvents: [DemoEvent] = [
        DemoEvent(id: "e1", camera: "Façade", category: "Personne", time: "Il y a 4 min", confidence: 94, summary: "Livreur devant le portail principal"),
        DemoEvent(id: "e2", camera: "Jardin", category: "Animal", time: "Il y a 19 min", confidence: 91, summary: "Passage sur la terrasse sud"),
        DemoEvent(id: "e3", camera: "Façade", category: "Véhicule", time: "Il y a 42 min", confidence: 89, summary: "Véhicule stationné dans l'allée"),
        DemoEvent(id: "e4", camera: "Entrée", category: "Personne", time: "Aujourd'hui · 11:18", confidence: 96, summary: "Arrivée devant le porche d'entrée"),
    ]

    // Interactive domotics states
    @State private var alarmMode = 1 // 0=Désarmée, 1=Maison, 2=Absent
    @State private var targetTemp: Double = 20.5
    @State private var livingLightOn = true
    @State private var livingBrightness: Double = 75
    @State private var terraceLightOn = false
    @State private var shutterOpen = true
    @State private var gatePulse = false

    private let hourlyData: [[Double]] = [
        [0.4, 0.3, 0.3, 0.3, 0.4, 0.6, 1.2, 1.8, 1.5, 1.1, 0.9, 1.4, 2.2, 2.6, 2.8, 2.4, 1.9, 1.6, 2.1, 2.5, 1.9, 1.3, 0.8, 0.5],
        [11.2, 13.4, 9.8, 12.1, 14.6, 10.9, 12.8],
        [12, 11, 14, 10, 9, 13, 15, 11, 12, 10, 8, 11, 13, 12, 14, 11],
    ]

    var body: some View {
        TabView(selection: $selectedTab) {
            energyTab
                .tabItem { Label("Énergie", systemImage: "bolt.fill") }
                .tag(0)

            camerasTab
                .tabItem { Label("Caméras", systemImage: "video.fill") }
                .tag(1)

            domoticsTab
                .tabItem { Label("Domotique", systemImage: "lightbulb.fill") }
                .tag(2)

            demoSettingsTab
                .tabItem { Label("Réglages", systemImage: "gearshape.fill") }
                .tag(3)
        }
        .tint(DariTheme.ink)
        .preferredColorScheme(.dark)
        .sheet(item: $selectedEvent) { ev in
            eventDetailSheet(ev)
        }
        .onAppear {
            if store.demoInitialTab != 0 {
                selectedTab = store.demoInitialTab
            }
        }
    }

    // MARK: - Top Demo Strip
    private var demoBanner: some View {
        HStack(spacing: 10) {
            DariArchMark(size: 28)
            VStack(alignment: .leading, spacing: 1) {
                Text("Mode Démo · Maison Exemple")
                    .font(.caption.weight(.semibold))
                    .foregroundColor(DariTheme.ink)
                Text("Données simulées hors-ligne")
                    .font(.caption2)
                    .foregroundColor(DariTheme.muted)
            }
            Spacer()
            Button {
                DariHaptic.impact(.light)
                store.showOnboarding()
            } label: {
                Text("Mon serveur")
                    .font(.caption.weight(.semibold))
                    .foregroundColor(DariTheme.bg)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(DariTheme.ink)
                    .clipShape(Capsule())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(DariTheme.surface)
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(DariTheme.amber.opacity(0.32), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    // MARK: - Tab 1: Énergie
    private var energyTab: some View {
        NavigationStack {
            ScrollView(showsIndicators: false) {
                VStack(spacing: 16) {
                    demoBanner

                    // Hero KPI Grid (adaptive for iPhone & iPad)
                    let cols = Array(repeating: GridItem(.flexible(), spacing: 12), count: hSize == .regular ? 4 : 2)
                    LazyVGrid(columns: cols, spacing: 12) {
                        kpiTile(title: "CONSOMMATION", value: "1,42 kW", sub: "Talon veille 180 W", tint: DariTheme.ink, icon: "bolt.fill")
                        kpiTile(title: "SOLAIRE", value: "2,85 kW", sub: "Autoconsommation 74 %", tint: DariTheme.amber, icon: "sun.max.fill")
                        kpiTile(title: "RÉSEAU NET", value: "-1,43 kW", sub: "Injection surplus", tint: DariTheme.green, icon: "arrow.up.right.circle.fill")
                        kpiTile(title: "COÛT DU JOUR", value: "3,18 €", sub: "Tarif HP · 0,21 €/kWh", tint: DariTheme.blue, icon: "eurosign.circle.fill")
                    }

                    // Interactive chart card
                    DariCard {
                        VStack(alignment: .leading, spacing: 14) {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("COURBE DE CHARGE")
                                        .font(.caption.weight(.semibold))
                                        .foregroundColor(DariTheme.muted)
                                        .tracking(0.8)
                                    Text(energyPeriod == 0 ? "14,8 kWh aujourd'hui" : (energyPeriod == 1 ? "84,8 kWh sur 7 jours" : "342 kWh sur 30 jours"))
                                        .font(.headline.monospacedDigit())
                                        .foregroundColor(DariTheme.ink)
                                }
                                Spacer()
                                Picker("Période", selection: $energyPeriod) {
                                    Text("24H").tag(0)
                                    Text("7J").tag(1)
                                    Text("30J").tag(2)
                                }
                                .pickerStyle(.segmented)
                                .frame(width: 156)
                                .onChange(of: energyPeriod) { _ in DariHaptic.impact(.light) }
                            }

                            // Native responsive bar chart
                            let bars = hourlyData[energyPeriod]
                            let maxVal = max(bars.max() ?? 1, 0.1)
                            HStack(alignment: .bottom, spacing: energyPeriod == 0 ? 4 : 8) {
                                ForEach(Array(bars.enumerated()), id: \.offset) { idx, val in
                                    let ratio = CGFloat(val / maxVal)
                                    let isSolarPeak = (energyPeriod == 0 && (11...16).contains(idx))
                                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                                        .fill(isSolarPeak ? DariTheme.amber : DariTheme.ink.opacity(0.82))
                                        .frame(maxWidth: .infinity)
                                        .frame(height: max(10, ratio * 124))
                                        .animation(.spring(response: 0.35, dampingFraction: 0.8), value: energyPeriod)
                                }
                            }
                            .frame(height: 130, alignment: .bottom)
                            .padding(.top, 6)

                            HStack {
                                Label("Pic solaire 12h–16h", systemImage: "sun.max.fill")
                                    .font(.caption)
                                    .foregroundColor(DariTheme.amber)
                                Spacer()
                                Text("Météo · 11 °C · Ensoleillé")
                                    .font(.caption)
                                    .foregroundColor(DariTheme.muted)
                            }
                        }
                    }

                    // Active loads card
                    DariCard {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("APPAREILS ACTIFS DÉTECTÉS")
                                .font(.caption.weight(.semibold))
                                .foregroundColor(DariTheme.muted)
                                .tracking(0.8)

                            loadRow(name: "Pompe à chaleur Salon", detail: "Cycle confort · 20,5 °C", watts: "890 W", color: DariTheme.amber)
                            Divider().background(DariTheme.hairline)
                            loadRow(name: "Serveur Domotique & Réseau", detail: "Continu 24h/24", watts: "180 W", color: DariTheme.green)
                            Divider().background(DariTheme.hairline)
                            loadRow(name: "Réfrigérateur & Veilles", detail: "Talon normal", watts: "350 W", color: DariTheme.ink)
                        }
                    }
                }
                .padding(16)
                .padding(.bottom, 76)
                .frame(maxWidth: 960)
                .frame(maxWidth: .infinity)
            }
            .background(DariTheme.bg)
            .navigationTitle("Énergie")
        }
    }

    private func kpiTile(title: String, value: String, sub: String, tint: Color, icon: String) -> some View {
        DariCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(title)
                        .font(.caption2.weight(.semibold))
                        .foregroundColor(DariTheme.muted)
                        .tracking(0.7)
                    Spacer()
                    Image(systemName: icon)
                        .font(.caption)
                        .foregroundColor(tint)
                }
                Text(value)
                    .font(.system(size: 24, weight: .bold).monospacedDigit())
                    .foregroundColor(tint)
                Text(sub)
                    .font(.caption2)
                    .foregroundColor(DariTheme.muted)
                    .lineLimit(1)
            }
        }
    }

    private func loadRow(name: String, detail: String, watts: String, color: Color) -> some View {
        HStack {
            Circle().fill(color).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(.subheadline.weight(.medium)).foregroundColor(DariTheme.ink)
                Text(detail).font(.caption).foregroundColor(DariTheme.muted)
            }
            Spacer()
            Text(watts).font(.subheadline.weight(.semibold).monospacedDigit()).foregroundColor(DariTheme.ink)
        }
    }

    // MARK: - Tab 2: Caméras
    private var camerasTab: some View {
        NavigationStack {
            ScrollView(showsIndicators: false) {
                VStack(spacing: 16) {
                    demoBanner

                    // 1-tap native iOS alert test card
                    Button {
                        Task { await fireDemoAlert() }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: alertBannerSent ? "checkmark.circle.fill" : "bell.badge.fill")
                                .font(.system(size: 18))
                                .foregroundColor(alertBannerSent ? DariTheme.green : DariTheme.amber)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(alertBannerSent ? "Alerte iOS envoyée ✓" : "Tester une alerte caméra iOS")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundColor(DariTheme.ink)
                                Text("Déclenche une vraie bannière native avec son sur cet appareil")
                                    .font(.caption)
                                    .foregroundColor(DariTheme.muted)
                            }
                            Spacer()
                            Image(systemName: "play.fill")
                                .font(.caption)
                                .foregroundColor(DariTheme.ink)
                        }
                        .padding(14)
                        .background(DariTheme.surface)
                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(DariTheme.hairline, lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    // Camera Grid (1 col on iPhone, 2 cols on iPad)
                    let camCols = Array(repeating: GridItem(.flexible(), spacing: 14), count: hSize == .regular ? 2 : 1)
                    LazyVGrid(columns: camCols, spacing: 14) {
                        ForEach($cameras) { $cam in
                            cameraCard(cam: $cam)
                        }
                    }

                    // Filtered AI Events Timeline
                    DariCard {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Text("ÉVÉNEMENTS IA CAPTURÉS")
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(DariTheme.muted)
                                    .tracking(0.8)
                                Spacer()
                                Text("Stockage local")
                                    .font(.caption2)
                                    .foregroundColor(DariTheme.green)
                            }

                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    ForEach(["Tous", "Personne", "Animal", "Véhicule"], id: \.self) { f in
                                        Button {
                                            DariHaptic.impact(.light)
                                            cameraFilter = f
                                        } label: {
                                            Text(f)
                                                .font(.caption.weight(.semibold))
                                                .foregroundColor(cameraFilter == f ? DariTheme.bg : DariTheme.ink)
                                                .padding(.horizontal, 12)
                                                .padding(.vertical, 6)
                                                .background(cameraFilter == f ? DariTheme.ink : DariTheme.surfaceRaised)
                                                .clipShape(Capsule())
                                        }
                                    }
                                }
                            }

                            let filtered = demoEvents.filter { cameraFilter == "Tous" || $0.category == cameraFilter }
                            ForEach(filtered) { ev in
                                Button {
                                    DariHaptic.impact(.light)
                                    selectedEvent = ev
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: ev.category == "Personne" ? "figure.walk" : (ev.category == "Animal" ? "pawprint.fill" : "car.fill"))
                                            .font(.system(size: 15, weight: .semibold))
                                            .foregroundColor(DariTheme.green)
                                            .frame(width: 34, height: 34)
                                            .background(DariTheme.green.opacity(0.14))
                                            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))

                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 6) {
                                                Text("\(ev.category) · \(ev.camera)")
                                                    .font(.subheadline.weight(.semibold))
                                                    .foregroundColor(DariTheme.ink)
                                                Text("\(ev.confidence) %")
                                                    .font(.caption2.monospacedDigit())
                                                    .foregroundColor(DariTheme.green)
                                            }
                                            Text(ev.summary)
                                                .font(.caption)
                                                .foregroundColor(DariTheme.muted)
                                        }
                                        Spacer()
                                        Text(ev.time)
                                            .font(.caption2)
                                            .foregroundColor(DariTheme.muted)
                                    }
                                    .padding(.vertical, 4)
                                }
                                .buttonStyle(.plain)

                                if ev.id != filtered.last?.id {
                                    Divider().background(DariTheme.hairline)
                                }
                            }
                        }
                    }
                }
                .padding(16)
                .padding(.bottom, 76)
                .frame(maxWidth: 960)
                .frame(maxWidth: .infinity)
            }
            .background(DariTheme.bg)
            .navigationTitle("Caméras")
        }
    }

    private func cameraCard(cam: Binding<DemoCamera>) -> some View {
        let c = cam.wrappedValue
        return VStack(spacing: 0) {
            // Simulated live viewport with crisp #22c55e AI detection reticle
            GeometryReader { geo in
                ZStack(alignment: .topLeading) {
                    LinearGradient(
                        colors: [
                            Color(red: 19/255, green: 24/255, blue: 30/255),
                            Color(red: 11/255, green: 14/255, blue: 17/255),
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )

                    // Subtle architectural horizon & perspective lines
                    Path { p in
                        let w = geo.size.width
                        let h = geo.size.height
                        p.move(to: CGPoint(x: 0, y: h * 0.66))
                        p.addLine(to: CGPoint(x: w, y: h * 0.66))
                        p.move(to: CGPoint(x: w * 0.25, y: h))
                        p.addLine(to: CGPoint(x: w * 0.48, y: h * 0.66))
                        p.move(to: CGPoint(x: w * 0.82, y: h))
                        p.addLine(to: CGPoint(x: w * 0.60, y: h * 0.66))
                    }
                    .stroke(Color.white.opacity(0.08), lineWidth: 1)

                    // AI Detection Bounding Box (#22c55e)
                    if c.aiEnabled, let box = c.boxRect, let label = c.detectionLabel, let conf = c.confidence {
                        let rx = box.origin.x * geo.size.width
                        let ry = box.origin.y * geo.size.height
                        let rw = box.size.width * geo.size.width
                        let rh = box.size.height * geo.size.height

                        ZStack(alignment: .topLeading) {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(DariTheme.green, lineWidth: 2)
                                .background(DariTheme.green.opacity(0.09))
                                .frame(width: rw, height: rh)
                            Text("\(label) \(conf)%")
                                .font(.system(size: 10, weight: .bold).monospacedDigit())
                                .foregroundColor(.black)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(DariTheme.green)
                                .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                                .offset(y: -18)
                        }
                        .position(x: rx + rw / 2, y: ry + rh / 2)
                    }

                    // Top overlay pills
                    HStack {
                        HStack(spacing: 5) {
                            Circle().fill(DariTheme.green).frame(width: 6, height: 6)
                            Text(c.resolution)
                                .font(.system(size: 11, weight: .semibold).monospacedDigit())
                                .foregroundColor(DariTheme.ink)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(.black.opacity(0.62))
                        .clipShape(Capsule())

                        Spacer()

                        Text(c.tempC)
                            .font(.system(size: 11, weight: .medium).monospacedDigit())
                            .foregroundColor(DariTheme.ink)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(.black.opacity(0.55))
                            .clipShape(Capsule())
                    }
                    .padding(10)
                }
            }
            .frame(height: 170)

            // Footer controls
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(c.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(DariTheme.ink)
                    Text(c.zone)
                        .font(.caption)
                        .foregroundColor(DariTheme.muted)
                }
                Spacer()
                Button {
                    DariHaptic.impact(.light)
                    cam.aiEnabled.wrappedValue.toggle()
                } label: {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(c.aiEnabled ? DariTheme.green : DariTheme.muted)
                            .frame(width: 6, height: 6)
                        Text(c.aiEnabled ? "IA active" : "IA pause")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(c.aiEnabled ? DariTheme.green : DariTheme.muted)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(c.aiEnabled ? DariTheme.green.opacity(0.14) : DariTheme.surfaceRaised)
                    .clipShape(Capsule())
                }
            }
            .padding(12)
            .background(DariTheme.surface)
        }
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(DariTheme.hairline, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private func eventDetailSheet(_ ev: DemoEvent) -> some View {
        NavigationStack {
            VStack(spacing: 18) {
                DariCard {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Label("\(ev.category) détecté(e)", systemImage: "viewfinder")
                                .font(.headline)
                                .foregroundColor(DariTheme.green)
                            Spacer()
                            Text("\(ev.confidence) %")
                                .font(.subheadline.weight(.bold).monospacedDigit())
                                .foregroundColor(DariTheme.green)
                        }
                        Text("\(ev.camera) · \(ev.time)")
                            .font(.subheadline)
                            .foregroundColor(DariTheme.muted)
                        Text(ev.summary)
                            .font(.body)
                            .foregroundColor(DariTheme.ink)
                        Text("En mode connecté à votre serveur Dari, cet écran affiche la photo annotée haute définition et le clip MP4 enregistré localement sur votre serveur.")
                            .font(.caption)
                            .foregroundColor(DariTheme.muted)
                            .padding(.top, 4)
                    }
                }
                Spacer()
            }
            .padding(16)
            .background(DariTheme.bg)
            .navigationTitle("Détail de l'événement")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Fermer") { selectedEvent = nil }
                }
            }
        }
        .presentationDetents([.medium])
        .preferredColorScheme(.dark)
    }

    // MARK: - Tab 3: Domotique
    private var domoticsTab: some View {
        NavigationStack {
            ScrollView(showsIndicators: false) {
                VStack(spacing: 16) {
                    demoBanner

                    // Alarm control card
                    DariCard {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Label("Sécurité & Alarme", systemImage: alarmMode == 0 ? "lock.open.fill" : "shield.checkered")
                                    .font(.headline)
                                    .foregroundColor(alarmMode == 0 ? DariTheme.muted : DariTheme.green)
                                Spacer()
                                Text(alarmMode == 0 ? "Désarmée" : (alarmMode == 1 ? "Armée · Nuit" : "Armée · Absent"))
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(alarmMode == 0 ? DariTheme.muted : DariTheme.green)
                            }
                            Picker("Alarme", selection: $alarmMode) {
                                Text("Désarmée").tag(0)
                                Text("Maison").tag(1)
                                Text("Absent").tag(2)
                            }
                            .pickerStyle(.segmented)
                            .onChange(of: alarmMode) { _ in DariHaptic.impact(.medium) }
                        }
                    }

                    // Climate thermostat card
                    DariCard {
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("CHAUFFAGE SALON")
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(DariTheme.muted)
                                    .tracking(0.8)
                                Text(String(format: "%.1f °C", targetTemp))
                                    .font(.system(size: 32, weight: .bold).monospacedDigit())
                                    .foregroundColor(DariTheme.amber)
                                Text("Température mesurée : 20,2 °C · Confort")
                                    .font(.caption)
                                    .foregroundColor(DariTheme.muted)
                            }
                            Spacer()
                            HStack(spacing: 10) {
                                Button {
                                    DariHaptic.impact(.light)
                                    targetTemp = max(15.0, targetTemp - 0.5)
                                } label: {
                                    Image(systemName: "minus")
                                        .font(.headline)
                                        .foregroundColor(DariTheme.ink)
                                        .frame(width: 42, height: 42)
                                        .background(DariTheme.surfaceRaised)
                                        .clipShape(Circle())
                                }
                                Button {
                                    DariHaptic.impact(.light)
                                    targetTemp = min(26.0, targetTemp + 0.5)
                                } label: {
                                    Image(systemName: "plus")
                                        .font(.headline)
                                        .foregroundColor(DariTheme.bg)
                                        .frame(width: 42, height: 42)
                                        .background(DariTheme.ink)
                                        .clipShape(Circle())
                                }
                            }
                        }
                    }

                    // Lighting & Openings
                    DariCard {
                        VStack(spacing: 14) {
                            Toggle(isOn: $livingLightOn) {
                                Label("Éclairage Salon (\(Int(livingBrightness)) %)", systemImage: "lightbulb.fill")
                                    .foregroundColor(DariTheme.ink)
                            }
                            .tint(DariTheme.amber)
                            .onChange(of: livingLightOn) { _ in DariHaptic.impact(.light) }

                            if livingLightOn {
                                Slider(value: $livingBrightness, in: 10...100, step: 5)
                                    .tint(DariTheme.amber)
                            }

                            Divider().background(DariTheme.hairline)

                            Toggle(isOn: $terraceLightOn) {
                                Label("Éclairage Terrasse", systemImage: "lamp.floor.fill")
                                    .foregroundColor(DariTheme.ink)
                            }
                            .tint(DariTheme.amber)
                            .onChange(of: terraceLightOn) { _ in DariHaptic.impact(.light) }

                            Divider().background(DariTheme.hairline)

                            HStack {
                                Label("Volet Baie vitrée", systemImage: shutterOpen ? "blinds.horizontal.open" : "blinds.horizontal.closed")
                                    .foregroundColor(DariTheme.ink)
                                Spacer()
                                Button(shutterOpen ? "Fermer" : "Ouvrir") {
                                    DariHaptic.impact(.medium)
                                    shutterOpen.toggle()
                                }
                                .font(.caption.weight(.semibold))
                                .foregroundColor(DariTheme.bg)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 7)
                                .background(DariTheme.ink)
                                .clipShape(Capsule())
                            }

                            Divider().background(DariTheme.hairline)

                            HStack {
                                Label("Portail d'entrée", systemImage: "door.garage.closed")
                                    .foregroundColor(DariTheme.ink)
                                Spacer()
                                Button(gatePulse ? "Ouverture…" : "Ouvrir") {
                                    DariHaptic.notify(.success)
                                    gatePulse = true
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { gatePulse = false }
                                }
                                .font(.caption.weight(.semibold))
                                .foregroundColor(gatePulse ? DariTheme.bg : DariTheme.ink)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 7)
                                .background(gatePulse ? DariTheme.green : DariTheme.surfaceRaised)
                                .clipShape(Capsule())
                            }
                        }
                    }
                }
                .padding(16)
                .padding(.bottom, 76)
                .frame(maxWidth: 960)
                .frame(maxWidth: .infinity)
            }
            .background(DariTheme.bg)
            .navigationTitle("Domotique")
        }
    }

    // MARK: - Tab 4: Réglages
    private var demoSettingsTab: some View {
        NativeSettingsSheet(store: store, showCloseButton: false)
    }

    private func fireDemoAlert() async {
        let center = UNUserNotificationCenter.current()
        let granted = (try? await center.requestAuthorization(options: [.alert, .badge, .sound])) ?? false
        guard granted else { return }
        let content = UNMutableNotificationContent()
        content.title = "Dari · Personne détectée"
        content.subtitle = "Façade · IA locale (94 %)"
        content.body = "Mouvement détecté devant le portail principal."
        content.sound = .default
        let req = UNNotificationRequest(identifier: "dari-demo-cam-\(UUID().uuidString)", content: content, trigger: nil)
        try? await center.add(req)
        DariHaptic.notify(.success)
        alertBannerSent = true
        try? await Task.sleep(nanoseconds: 3_000_000_000)
        alertBannerSent = false
    }
}
