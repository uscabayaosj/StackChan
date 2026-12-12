        std::ofstream movie(dir + "/camera.rgb565", std::ios::binary);
        auto render = [&](int count) {
            for (int i = 0; i < count; ++i) {
                tick();
                movie.write(reinterpret_cast<const char*>(fb.data()), sizeof(fb));
            }
        };
        render(4);
        check(a.playPhotoShutter() == 1188, "unexpected shutter timing");
        render(4);
        auto lens = fb;
        check(diff(first, lens, 85, 145, 150, 80) > 8000, "camera absent");
        check(diff(first, lens, 90, 80, 140, 24) < 150, "photo covered avatar");
        render(2);
        check(diff(lens, fb, 187, 125, 35, 40) > 100, "missing flash");
        render(7);
        check(diff(first, fb, 140, 120, 40, 35) > 800, "missing print");
        render(8);
        check(diff(first, fb, 90, 170, 140, 26) < 100, "camera did not clear");
        a.setRemoteCamera(true);
        render(6);
        auto remote = fb;
        check(diff(first, remote, 86, 80, 148, 68) > 6000, "missing goggles");
        a.setRemoteCamera(true);
        render(4);
        check(diff(remote, fb, 90, 85, 140, 50) == 0, "stream frame flicker");
        a.playPhotoShutter();
        render(5);
        check(diff(remote, fb, 85, 150, 150, 70) > 7000, "remote still missing camera");
        check(diff(remote, fb, 90, 85, 140, 40) == 0, "remote still missing goggles");
        render(16);
        check(diff(remote, fb, 86, 80, 148, 68) == 0, "goggles removed too soon");
        a.setRemoteCamera(false);
        render(6);
        check(diff(first, fb, 90, 85, 140, 20) < 150, "goggles left behind");
        check(movie.good(), "frame write failed");
        std::cout << "PASS photo, flash, print, remote live, remote photo, cleanup\n";
